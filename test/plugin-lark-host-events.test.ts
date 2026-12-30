/**
 * `host.lark.exchange_v1`: the host's own Feishu requests as events, written
 * before the caller gets its result, in the chat's Feishu lane.
 */
import './helpers/require-fenced-data-dir.js';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_EXCHANGE_EVENT, type EventV1, type LarkExchangeV1 } from '../src/core/plugins/events/contract.js';
import type { EventObserver } from '../src/core/plugins/events/grants.js';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import {
  appendLarkExchange, buildExchangeEvent, createExchangeRecorder, createStreamingCoalescer, drainLarkExchangeSpool,
  exchangeSpoolPath, exchangeSpoolPending, feishuLane, spoolLarkExchange, STREAMING_INTERVAL_MS,
} from '../src/core/plugins/events/lark-exchange.js';
import { feishuEvent } from '../src/core/plugins/events/feishu.js';
import { buildHostEvent, parseHostEventRequest } from '../src/core/plugins/events/host-events.js';
import { createEventObserverRuntime } from '../src/core/plugins/events/runtime.js';
import { postPluginEvent } from '../src/core/plugins/events/service.js';
import { registerLarkConnectionHealth } from '../src/im/lark/transport/connection-health.js';
import { onLarkExchange, wrapLarkHttpInstance, type LarkExchange } from '../src/im/lark/transport/hooks.js';
import { observeChats } from './helpers/plugin-grant.js';

const appId = 'cli_fixture';
const chat = 'oc_fixture_chat';
const other = 'oc_fixture_other';
const receive = 'im.message.receive_v1';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

/** An axios-shaped instance that answers like the SDK's: body unwrapped,
 * non-2xx thrown with `response`. Records every config it was given. */
function fakeAxios(reply: (config: any) => { status: number; data: unknown; headers?: Record<string, string> }) {
  const configs: any[] = [];
  const base = {
    defaults: { timeout: 15_000 },
    interceptors: {},
    async request(config: any) {
      configs.push(config);
      const { status, data, headers = {} } = reply(config);
      const ok = config.validateStatus ? config.validateStatus(status) : status >= 200 && status < 300;
      if (!ok) throw Object.assign(new Error(`status ${status}`), { isAxiosError: true, response: { status, data, headers } });
      return config.$return_headers ? { data, headers } : data;
    },
  };
  return { base, configs };
}

const exchange = (overrides: Partial<LarkExchangeV1> = {}): LarkExchangeV1 => ({
  exchangeId: `x-${Math.random()}`, at: 1, method: 'POST', path: '/open-apis/im/v1/messages',
  query: { receive_id_type: 'chat_id' }, status: 200, response: { code: 0, data: { message_id: 'om_sent', chat_id: chat } },
  operation: 'send', messageId: 'om_sent', chatId: chat, ...overrides,
});

const observer = (pluginId: string, types: string[], chats = [chat]): EventObserver =>
  ({ pluginId, types: new Set(types), grant: observeChats(types, chats) });

describe('transport observer', () => {
  it('hands a successful write to listeners before the caller gets the result', async () => {
    const { base } = fakeAxios(() => ({ status: 200, data: { code: 0, data: { message_id: 'om_new', chat_id: chat } } }));
    const order: string[] = [];
    let release!: () => void;
    const written = new Promise<void>(resolve => { release = resolve; });
    cleanup.push(onLarkExchange(async record => { order.push(`record:${record.operation}:${record.chatId}`); await written; order.push('written'); },
      id => id === appId));
    const client = wrapLarkHttpInstance(appId, base);
    const call = client.request({ method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages',
      params: { receive_id_type: 'chat_id' }, data: { receive_id: chat, msg_type: 'text', content: '{"text":"hi"}' } })
      .then((body: any) => { order.push('caller'); return body; });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(order).toEqual(['record:send:oc_fixture_chat']);
    release();
    await expect(call).resolves.toEqual({ code: 0, data: { message_id: 'om_new', chat_id: chat } });
    expect(order).toEqual(['record:send:oc_fixture_chat', 'written', 'caller']);
  });

  it('routes a confirmed DELETE to mirrors with the original message id', async () => {
    const { base } = fakeAxios(() => ({ status: 200, data: { code: 0 } }));
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    await wrapLarkHttpInstance(appId, base).request({ method: 'delete', url: '/open-apis/im/v1/messages/om_reply' });
    expect(records).toMatchObject([{ operation: 'recall', messageId: 'om_reply' }]);
  });

  it('does not record a write Feishu refused, and still throws it to the caller', async () => {
    const { base } = fakeAxios(() => ({ status: 400, data: { code: 230011, msg: 'recalled' } }));
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    const client = wrapLarkHttpInstance(appId, base);
    await expect(client.request({ method: 'put', url: '/open-apis/im/v1/messages/om_x', data: {} }))
      .rejects.toMatchObject({ response: { status: 400 } });
    expect(records).toEqual([]);
  });

  it('passes the request through unchanged when no listener wants the app', async () => {
    const { base, configs } = fakeAxios(() => ({ status: 200, data: { code: 0 } }));
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }, () => false));
    const client = wrapLarkHttpInstance(appId, base);
    const config = { method: 'post', url: '/open-apis/im/v1/messages', data: { a: 1 } };
    await client.request(config);
    expect(configs).toEqual([config]);
    expect(records).toEqual([]);
  });

  it('never reports auth endpoints or plain reads', async () => {
    const { base } = fakeAxios(() => ({ status: 200, data: { code: 0, tenant_access_token: 't-x' } }));
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    const client = wrapLarkHttpInstance(appId, base);
    await client.post('/open-apis/auth/v3/tenant_access_token/internal', { app_id: appId });
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_x' });
    expect(records).toEqual([]);
  });

  it('a failing listener does not fail the call', async () => {
    const { base } = fakeAxios(() => ({ status: 200, data: { code: 0, data: { message_id: 'om_y' } } }));
    cleanup.push(onLarkExchange(() => { throw new Error('boom'); }));
    const client = wrapLarkHttpInstance(appId, base);
    await expect(client.request({ method: 'delete', url: '/open-apis/im/v1/messages/om_y' })).resolves.toMatchObject({ code: 0 });
  });
});

describe('exchange events', () => {
  it('go to granted plugins only, in the chat Feishu lane, ordered with the chat messages', async () => {
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    const observers = [observer('mirror', [receive, HOST_EXCHANGE_EVENT]), observer('elsewhere', [HOST_EXCHANGE_EVENT], [other])];
    const delivered: Array<[string, EventV1]> = [];
    const runtime = createEventObserverRuntime({
      appId, openJournal: () => journal, closeJournal: () => {}, observers: () => observers,
      deliver: (async (plugin: string, event: EventV1) => { delivered.push([plugin, event]); }) as never, report: vi.fn(),
    });
    cleanup.push(() => runtime.close());
    runtime.start();
    const message = (id: string) => ({ sender: { sender_type: 'user', sender_id: { open_id: 'ou_fixture' } },
      message: { message_id: id, chat_id: chat, chat_type: 'group', content: '{"text":"x"}', message_type: 'text' } });
    runtime.tap(receive, message('om_first'));
    appendLarkExchange(journal, appId, observers, exchange({ messageId: 'om_sent' }));
    runtime.tap(receive, message('om_after'));
    await runtime.settled();
    expect(delivered.map(([plugin, event]) => `${plugin}:${event.subject?.id}`))
      .toEqual(['mirror:om_first', 'mirror:om_sent', 'mirror:om_after']);
    const lanes = new Set(delivered.map(([, event]) => event.partition));
    expect(lanes.size).toBe(1);
    // The lane is exactly the one Feishu events of this chat use.
    expect([...lanes][0]).toBe(feishuEvent(appId, receive, message('om_z'), 1)!.partition);
  });

  it('finds the chat of a message-only exchange from the journal, else goes to the unresolved lane', () => {
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    journal.rememberLocation('', 'om_known', { chatId: chat }, 1);
    const known = buildExchangeEvent(appId, exchange({ chatId: undefined, messageId: 'om_known', operation: 'edit' }),
      (tenant, id) => journal.locate(tenant, id));
    expect(known.scope).toEqual({ kind: 'chat', id: chat });
    const unknown = buildExchangeEvent(appId, exchange({ chatId: undefined, messageId: 'om_unknown' }));
    expect(unknown.scope).toEqual({ kind: 'unresolved' });
    expect(unknown.partition).toBe(feishuLane(appId, undefined));
  });

  it('replaces a body over the bound with a marker', () => {
    const big = { code: 0, data: { content: 'x'.repeat(200 * 1024) } };
    const event = buildExchangeEvent(appId, exchange({ response: big, requestBody: big }));
    const data = event.data as LarkExchangeV1;
    expect(data.response).toMatchObject({ omitted: true });
    expect(data.requestBody).toMatchObject({ omitted: true });
    expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThan(128 * 1024);
  });

  it('never push out other plugins\' undelivered events', () => {
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    const observers = [observer('mirror', [HOST_EXCHANGE_EVENT])];
    journal.append(feishuEvent(appId, receive, { message: { message_id: 'om_waiting', chat_id: chat, chat_type: 'group',
      content: '{"text":"x"}', message_type: 'text' } }, 1)!, ['slow']);
    for (let i = 0; i < 2100; i++) appendLarkExchange(journal, appId, observers, exchange({ messageId: undefined }));
    const head = journal.head({ pluginId: 'slow', partition: JSON.stringify([appId, 'chat', chat]) });
    expect(head?.kind).toBe('event');
  });

  it('streaming CardKit updates: the first at once, at most one per interval, the final always', () => {
    let now = 0;
    const keep = createStreamingCoalescer(() => now);
    const update = (final: boolean) => exchange({ operation: 'cardkit_update', cardId: 'card_1', streaming: { final } });
    const kept: boolean[] = [];
    kept.push(keep(update(false)));
    now += STREAMING_INTERVAL_MS / 2; kept.push(keep(update(false)));
    now += STREAMING_INTERVAL_MS / 2; kept.push(keep(update(false)));
    now += 1; kept.push(keep(update(true)));
    expect(kept).toEqual([true, false, true, true]);
    // Other operations are never coalesced.
    expect(keep(exchange())).toBe(true);
    expect(keep(exchange())).toBe(true);
  });

  it('accepts only valid optional response kinds and preserves delivery identity', () => {
    const delivery = { op: 'delivery', appId, operation: 'update', messageId: 'om_card', operationId: 'version-2' } as const;
    const legacy = buildHostEvent(delivery, () => undefined);
    expect(legacy.data).not.toHaveProperty('responseKind');
    for (const responseKind of ['progress', 'auxiliary', 'final'] as const) {
      const request = parseHostEventRequest({ ...delivery, responseKind });
      if (request?.op !== 'delivery') throw new Error('delivery receipt was rejected');
      const event = buildHostEvent(request, () => undefined);
      expect(event.id).toBe(legacy.id);
      expect(event.data).toHaveProperty('responseKind', responseKind);
    }
    expect(parseHostEventRequest({ ...delivery, responseKind: 'terminal' })).toBeUndefined();
    expect(parseHostEventRequest({ ...delivery, responseKind: null })).toBeUndefined();
  });

  it('an exchange crosses the daemon IPC only in its exact shape', () => {
    const value = exchange();
    expect(parseHostEventRequest({ op: 'exchange', appId, exchange: value })).toEqual({ op: 'exchange', appId, exchange: value });
    expect(parseHostEventRequest({ op: 'exchange', appId, exchange: { ...value, path: '/elsewhere' } })).toBeUndefined();
    expect(parseHostEventRequest({ op: 'exchange', appId, exchange: { ...value, query: { a: 1 } } })).toBeUndefined();
  });
});

describe('CLI recording', () => {
  it('spools when the daemon is unreachable; the daemon appends the spool in order', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'lark-exchange-'));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const record = createExchangeRecorder({
      owns: () => false, appendLocally: () => { throw new Error('not owner'); },
      forward: async () => { throw new Error('event_journal_owner_offline'); }, dataDir: () => dataDir,
    });
    await record(appId, exchange({ exchangeId: 'a' }));
    await record(appId, exchange({ exchangeId: 'b' }));
    const appended: string[] = [];
    expect(drainLarkExchangeSpool(dataDir, appId, value => appended.push(value.exchangeId))).toBe(2);
    expect(appended).toEqual(['a', 'b']);
    expect(exchangeSpoolPending(dataDir, appId)).toBe(false);
    expect(drainLarkExchangeSpool(dataDir, appId, () => { throw new Error('nothing left'); })).toBe(0);
  });

  it('waits for the daemon to take the exchange', async () => {
    let taken = false;
    const record = createExchangeRecorder({
      owns: () => false, appendLocally: () => {},
      forward: async () => { await new Promise(resolve => setTimeout(resolve, 5)); taken = true; }, dataDir: () => '/nonexistent',
    });
    await record(appId, exchange());
    expect(taken).toBe(true);
  });
});

describe('newly scoped Feishu types', () => {
  it.each(['im.chat.updated_v1', 'im.chat.member.user.withdrawn_v1', 'im.chat.access_event.bot_p2p_chat_entered_v1'])(
    '%s goes to its chat lane', type => {
      const event = feishuEvent(appId, type, { chat_id: chat, operator_id: { open_id: 'ou_x' } }, 1);
      expect(event?.scope).toMatchObject({ kind: 'chat', id: chat });
      expect(event?.partition).toBe(JSON.stringify([appId, 'chat', chat]));
    });
});

describe('event delivery headers', () => {
  it('carry the host address and the long connection state', async () => {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ schemaVersion: 1, acceptedEventId: JSON.parse(body).id }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => server.close(resolve)));
    vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', '41234');
    cleanup.push(() => vi.unstubAllEnvs());
    cleanup.push(registerLarkConnectionHealth(appId, () => ({ state: 'connected', since: 1000, attempts: 1, lastInboundAt: 2000 })));
    const event = { ...feishuEvent(appId, receive, { message: { message_id: 'om_h', chat_id: chat } }, 1)!, seq: 1 };
    await postPluginEvent((server.address() as AddressInfo).port, 'token', event, new AbortController().signal);
    expect(seen[0]?.['x-botmux-host']).toBe('http://127.0.0.1:41234');
    expect(seen[0]?.['x-botmux-ingress']).toBe('state=connected; since=1000; inbound=2000');
  });
});

describe('review: exchanges that must not go missing', () => {
  it('a write whose answer never came is reported as an unknown outcome in its chat lane', async () => {
    const base = {
      defaults: {}, interceptors: {},
      async request() { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); },
    };
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    const client = wrapLarkHttpInstance(appId, base);
    await expect(client.request({ method: 'post', url: '/open-apis/im/v1/messages', params: { receive_id_type: 'chat_id', receive_id: chat },
      data: { receive_id: chat, msg_type: 'text', content: '{"text":"x"}' } })).rejects.toThrow('socket hang up');
    expect(records).toEqual([expect.objectContaining({ operation: 'send', status: 0, response: { outcome: 'unknown' }, chatId: chat })]);
  });

  it('the host\'s own sends are remembered, so a later edit of one lands in its chat', () => {
    const journal = new EventJournal(':memory:');
    cleanup.push(() => journal.close());
    const observers = [observer('mirror', [HOST_EXCHANGE_EVENT])];
    appendLarkExchange(journal, appId, observers, exchange({ messageId: 'om_mine', chatId: chat }));
    appendLarkExchange(journal, appId, observers, exchange({ method: 'PUT', path: '/open-apis/im/v1/messages/om_mine',
      operation: 'edit', messageId: 'om_mine', chatId: undefined, response: { code: 0 } }));
    const head = journal.head({ pluginId: 'mirror', partition: feishuLane(appId, chat) });
    expect(head?.kind).toBe('event');
    if (head?.kind === 'event') journal.advance(head.pending);
    const edit = journal.head({ pluginId: 'mirror', partition: feishuLane(appId, chat) });
    expect(edit?.kind === 'event' && (edit.pending.event.data as LarkExchangeV1).operation).toBe('edit');
  });

  it('cards stay bound to their messages across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lark-cards-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const first = new EventJournal(join(dir, 'j.sqlite'));
    first.rememberCard('card_1', 'om_card', 1);
    first.close();
    const second = new EventJournal(join(dir, 'j.sqlite'));
    cleanup.push(() => second.close());
    expect(second.cardMessage('card_1')).toBe('om_card');
  });
});

describe('review: the spool', () => {
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'lark-spool-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it('a failed append keeps the rest, in order, for the next drain', async () => {
    const dataDir = tempDir();
    const record = createExchangeRecorder({
      owns: () => false, appendLocally: () => {}, forward: async () => { throw new Error('event_journal_owner_offline'); },
      dataDir: () => dataDir,
    });
    for (const id of ['a', 'b', 'c']) await record(appId, exchange({ exchangeId: id }));
    const appended: string[] = [];
    expect(() => drainLarkExchangeSpool(dataDir, appId, value => {
      if (value.exchangeId === 'b') throw new Error('SQLITE_BUSY');
      appended.push(value.exchangeId);
    })).toThrow('SQLITE_BUSY');
    expect(exchangeSpoolPending(dataDir, appId)).toBe(true);
    drainLarkExchangeSpool(dataDir, appId, value => { appended.push(value.exchangeId); });
    expect(appended).toEqual(['a', 'b', 'c']);
    expect(exchangeSpoolPending(dataDir, appId)).toBe(false);
  });

  it('a record published while a drain runs is neither lost nor put ahead of an older stuck one', async () => {
    const dataDir = tempDir();
    spoolLarkExchange(dataDir, appId, exchange({ exchangeId: 'stuck' }));
    const appended: string[] = [];
    // The journal refuses the first record; meanwhile a CLI publishes a newer one.
    expect(() => drainLarkExchangeSpool(dataDir, appId, value => {
      spoolLarkExchange(dataDir, appId, exchange({ exchangeId: 'newer' }));
      throw new Error(`SQLITE_BUSY ${value.exchangeId}`);
    })).toThrow('SQLITE_BUSY stuck');
    drainLarkExchangeSpool(dataDir, appId, value => { appended.push(value.exchangeId); });
    expect(appended).toEqual(['stuck', 'newer']);
    expect(exchangeSpoolPending(dataDir, appId)).toBe(false);
  });

  it('the daemon spools an exchange it could not append, and drains again later', async () => {
    const dataDir = tempDir();
    const record = createExchangeRecorder({
      owns: () => true, appendLocally: () => { throw new Error('SQLITE_FULL'); },
      forward: async () => { throw new Error('unused'); }, dataDir: () => dataDir,
    });
    await record(appId, exchange({ exchangeId: 'kept' }));
    expect(exchangeSpoolPending(dataDir, appId)).toBe(true);
  });
});

describe('review: writes this host cannot see', () => {
  it('a sandboxed turn leaves an unknown-outcome marker in its chat lane; an unsandboxed one does not', async () => {
    const home = mkdtempSync(join(tmpdir(), 'lark-unobserved-home-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'lark-unobserved-data-'));
    cleanup.push(() => { rmSync(home, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); });
    vi.stubEnv('HOME', home);
    cleanup.push(() => vi.unstubAllEnvs());
    const { writePluginRegistry } = await import('../src/services/plugin-registry-store.js');
    const { registerBot } = await import('../src/bot-registry.js');
    const { claimEventJournal, ownedEventJournal, releaseEventJournal } = await import('../src/core/plugins/events/publisher.js');
    const { publishTurnLifecycle } = await import('../src/core/plugins/events/lifecycle.js');
    const app = 'cli_fixture_unobserved';
    writePluginRegistry({ schemaVersion: 1, plugins: { mirror: {
      id: 'mirror', packageName: 'mirror', version: '1.0.0', manifest: {},
      contributions: { service: {}, events: [{ source: 'host', mode: 'observe', endpoint: '/botmux/events/v1', types: [HOST_EXCHANGE_EVENT] }] },
    } as never } });
    registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', plugins: ['mirror'],
      pluginGrants: { mirror: observeChats([HOST_EXCHANGE_EVENT], [chat]) } } as never);
    claimEventJournal(app, dataDir);
    cleanup.push(() => releaseEventJournal(app));
    const owner = (sandboxEngaged: boolean) => ({ larkAppId: app, chatId: chat, session: { sessionId: 's1' },
      reportedIdentityModel: { sandboxEngaged } });
    publishTurnLifecycle(owner(false), 'terminal', { turnId: 'om_turn_host' });
    const lane = { pluginId: 'mirror', partition: feishuLane(app, chat) };
    expect(ownedEventJournal(app).head(lane)).toBeUndefined();
    publishTurnLifecycle(owner(true), 'terminal', { turnId: 'om_turn_sandboxed' });
    const head = ownedEventJournal(app).head(lane);
    expect(head?.kind === 'event' && head.pending.event.data).toMatchObject({ status: 0,
      response: { outcome: 'unknown', reason: 'unobserved_writer', turnId: 'om_turn_sandboxed' } });
  });
});

describe('review round 2: reads wait until the plugin has what the host recorded', () => {
  it('spooled, late and gap-covered scopes are not served until the plugin took them', async () => {
    const home = mkdtempSync(join(tmpdir(), 'lark-suspend-home-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'lark-suspend-data-'));
    cleanup.push(() => { rmSync(home, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }); });
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    cleanup.push(() => vi.unstubAllEnvs());
    const { writePluginRegistry } = await import('../src/services/plugin-registry-store.js');
    const { registerBot } = await import('../src/bot-registry.js');
    const { claimEventJournal, drainOwnedExchangeSpool, ownedEventJournal, releaseEventJournal } = await import('../src/core/plugins/events/publisher.js');
    const { isReadSuspended } = await import('../src/core/plugins/lark/install.js');
    const app = 'cli_fixture_suspend';
    writePluginRegistry({ schemaVersion: 1, plugins: { mirror: {
      id: 'mirror', packageName: 'mirror', version: '1.0.0', manifest: {},
      contributions: { service: {}, events: [{ source: 'host', mode: 'observe', endpoint: '/botmux/events/v1', types: [HOST_EXCHANGE_EVENT] }] },
    } as never } });
    registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', plugins: ['mirror'],
      pluginGrants: { mirror: observeChats([HOST_EXCHANGE_EVENT], [chat, other]) } } as never);
    claimEventJournal(app, dataDir);
    cleanup.push(() => releaseEventJournal(app));
    const unknown = { kind: 'unknown' } as const;
    const inChat = { kind: 'chats', ids: [other] } as const;
    expect(isReadSuspended(app, 'mirror', unknown)).toBe(false);
    // A CLI's exchange waits in the spool: nothing of the bot is served.
    spoolLarkExchange(dataDir, app, exchange());
    expect(isReadSuspended(app, 'mirror', inChat)).toBe(true);
    expect(drainOwnedExchangeSpool(app, dataDir)).toBe(true);
    // In the journal, but the plugin has not acknowledged it yet.
    expect(isReadSuspended(app, 'mirror', inChat)).toBe(true);
    const journal = ownedEventJournal(app);
    const head = journal.head({ pluginId: 'mirror', partition: feishuLane(app, chat) });
    if (head?.kind === 'event') journal.advance(head.pending);
    expect(isReadSuspended(app, 'mirror', inChat)).toBe(false);
    // A gap the plugin has not taken holds its own chat and unknown reads.
    journal.append({ ...buildExchangeEvent(app, exchange({ exchangeId: 'old', chatId: chat })), receivedAt: 1 }, ['mirror']);
    journal.prune(100 * 24 * 60 * 60 * 1000);
    expect(isReadSuspended(app, 'mirror', { kind: 'chats', ids: [chat] })).toBe(true);
    expect(isReadSuspended(app, 'mirror', unknown)).toBe(true);
    expect(isReadSuspended(app, 'mirror', inChat)).toBe(false);
  });
});
