/**
 * F3: a plugin reads Feishu through the host. Path, query and answer are
 * Feishu's; only listed read routes, app identity, chats in the plugin's
 * `lark.read` scope.
 */
import './helpers/require-fenced-data-dir.js';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import * as Lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { LarkTurnRecall } from '../src/services/lark-turn-recall.js';
import { hostApiDeps } from '../src/core/plugins/lark/install.js';
import { registerBot } from '../src/bot-registry.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import type { PluginGrant } from '../src/core/plugins/grants.js';
import { readPluginGrants } from '../src/core/plugins/grants.js';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { readFeishuDirect } from '../src/core/plugins/lark/direct-read.js';
import {
  handlePluginLarkRead, isPluginLarkReadRoute, writeHostApiResult, type HostApiDeps, type LedgerLine, type RawRead,
} from '../src/core/plugins/lark/host-api.js';
import type { LarkGet } from '../src/im/lark/transport/hooks.js';
import { encodePageToken } from '../src/im/lark/transport/page-token.js';

const appId = 'cli_fixture_host_api';
const chat = 'oc_fixture_in';
const outside = 'oc_fixture_out';
const token = 'fixture-token';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const readGrant = (scope: object, capabilities = ['lark.read']): PluginGrant =>
  readPluginGrants({ reader: [{ scope, capabilities }] }, isEventType)!.reader!;

const ok = (body: unknown, headers: Record<string, string> = {}): RawRead =>
  ({ kind: 'response', response: { status: 200, headers: { 'content-type': 'application/json', ...headers }, body } });

function deps(overrides: Partial<HostApiDeps> = {}) {
  const reads: LarkGet[] = [];
  const ledger: LedgerLine[] = [];
  const value: HostApiDeps = {
    servesApp: id => id === appId,
    grant: (_app, plugin) => plugin === 'reader' ? readGrant({ chats: [chat] }) : undefined,
    tokenMatches: (_plugin, candidate) => candidate === token,
    readDirect: async request => { reads.push(request); return ok({ code: 0, data: { chat_id: chat } }); },
    chatOfMessage: async () => undefined,
    ledger: (_app, line) => { ledger.push(line); },
    ...overrides,
  };
  return { value, reads, ledger };
}

const request = (path: string, headers: Record<string, string> = {}) => ({
  method: 'GET', url: `/api/plugins/lark/v1${path}`,
  headers: { authorization: `Bearer ${token}`, 'x-botmux-plugin': 'reader', 'x-lark-app-id': appId, ...headers },
}) as unknown as IncomingMessage;

describe('who may read', () => {
  it.each([
    ['a wrong token', { authorization: 'Bearer nope' }, 'unauthenticated'],
    ['no plugin id', { 'x-botmux-plugin': '' }, 'unauthenticated'],
    ['a browser origin', { origin: 'http://evil.example' }, 'origin'],
    ['another app', { 'x-lark-app-id': 'cli_other' }, 'app'],
  ])('refuses %s', async (_label, headers, reason) => {
    const { value, reads } = deps();
    const result = await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}`, headers), value);
    expect(result.status).toBe(403);
    expect(result.headers['x-botmux-denied']).toBe(reason);
    expect(result.body).toEqual({ code: -1, msg: `read_denied:${reason}` });
    expect(reads).toEqual([]);
  });

  it('refuses a plugin without lark.read', async () => {
    const { value, reads } = deps({ grant: () => readGrant({ chats: [chat] }, ['lark.read.serve']) });
    const result = await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}`), value);
    expect(result.headers['x-botmux-denied']).toBe('grant');
    expect(reads).toEqual([]);
  });

  it('refuses routes off the read list', async () => {
    const { value, reads } = deps();
    for (const path of ['/open-apis/im/v1/images/img_x', '/open-apis/auth/v3/tenant_access_token/internal',
      '/open-apis/docx/v1/documents/x', `/open-apis/im/v1/chats/${chat}/announcement`]) {
      expect((await handlePluginLarkRead(request(path), value)).headers['x-botmux-denied']).toBe('route');
    }
    expect((await handlePluginLarkRead({ ...request(`/open-apis/im/v1/chats/${chat}`), method: 'POST' } as never, value))
      .headers['x-botmux-denied']).toBe('method');
    expect(reads).toEqual([]);
  });

  it('only the plugin read path bypasses the host secret', () => {
    expect(isPluginLarkReadRoute('GET', '/api/plugins/lark/v1/open-apis/im/v1/messages')).toBe(true);
    expect(isPluginLarkReadRoute('POST', '/api/plugins/lark/v1/open-apis/im/v1/messages')).toBe(false);
    expect(isPluginLarkReadRoute('GET', '/api/plugins/lark/v1/other')).toBe(false);
  });
});

describe('scope', () => {
  it('refuses a chat outside the grant before reading', async () => {
    const { value, reads } = deps();
    const list = await handlePluginLarkRead(request(`/open-apis/im/v1/messages?container_id_type=chat&container_id=${outside}`), value);
    expect(list.headers['x-botmux-denied']).toBe('scope');
    expect(reads).toEqual([]);
  });

  it('withholds an answer by message ID that turns out to be in another chat', async () => {
    const { value, reads } = deps({ readDirect: async () => ok({ code: 0, data: { items: [{ message_id: 'om_a', chat_id: outside }] } }) });
    const result = await handlePluginLarkRead(request('/open-apis/im/v1/messages/om_a'), value);
    expect(result.status).toBe(403);
    expect(result.headers['x-botmux-denied']).toBe('scope');
    expect(JSON.stringify(result.body)).not.toContain(outside);
    expect(reads).toEqual([]);
  });

  it('checks every message of a batch read', async () => {
    const { value } = deps({ readDirect: async () => ok({ code: 0, data: { items: [
      { message_id: 'om_a', chat_id: chat }, { message_id: 'om_b', chat_id: outside }] } }) });
    expect((await handlePluginLarkRead(request('/open-apis/im/v1/messages/mget?message_ids=om_a&message_ids=om_b'), value)).status).toBe(403);
  });

  it('needs the message\'s chat in scope before fetching a file', async () => {
    const reads: LarkGet[] = [];
    const { value } = deps({
      chatOfMessage: async (_app, message) => message === 'om_in' ? chat : outside,
      readDirect: async request => { reads.push(request); return { kind: 'response', response: { status: 200, headers: {}, body: Readable.from(['x']) } }; },
    });
    expect((await handlePluginLarkRead(request('/open-apis/im/v1/messages/om_out/resources/file_k?type=file'), value)).status).toBe(403);
    expect(reads).toEqual([]);
    expect((await handlePluginLarkRead(request('/open-apis/im/v1/messages/om_in/resources/file_k?type=file'), value)).status).toBe(200);
  });

  it('a user profile names no chat and needs the unresolved scope', async () => {
    const chatsOnly = deps();
    expect((await handlePluginLarkRead(request('/open-apis/contact/v3/users/ou_x'), chatsOnly.value)).status).toBe(403);
    const unresolved = deps({ grant: () => readGrant({ chats: [chat], unresolved: true }) });
    expect((await handlePluginLarkRead(request('/open-apis/contact/v3/users/ou_x'), unresolved.value)).status).toBe(200);
  });
});

describe('answers', () => {
  it('passes Feishu\'s status, business error and rate-limit headers through', async () => {
    const { value } = deps({ readDirect: async () => ({ kind: 'response', response: { status: 429,
      headers: { 'content-type': 'application/json', 'x-ogw-ratelimit-limit': '50', 'x-ogw-ratelimit-reset': '1', 'set-cookie': 'x' },
      body: { code: 99991400, msg: 'request trigger frequency limit' } } }) });
    const result = await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}`), value);
    expect(result).toEqual({ status: 429, headers: { 'content-type': 'application/json', 'x-ogw-ratelimit-limit': '50',
      'x-ogw-ratelimit-reset': '1' }, body: { code: 99991400, msg: 'request trigger frequency limit' } });
  });

  it('passes the query and Range on unchanged, repeated keys kept', async () => {
    const { value, reads } = deps();
    await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}/members?member_id_type=open_id&page_size=50`,
      { range: 'bytes=0-9' }), value);
    expect(reads[0]).toMatchObject({ path: `/open-apis/im/v1/chats/${chat}/members`, search: 'member_id_type=open_id&page_size=50',
      range: 'bytes=0-9', consumer: 'plugin:reader' });
  });

  it('reports Feishu out of reach distinctly, and a throttled background read', async () => {
    const down = deps({ readDirect: async () => ({ kind: 'unreachable' }) });
    const result = await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}`), down.value);
    expect(result.status).toBe(502);
    expect(result.headers['x-botmux-upstream']).toBe('unreachable');
    const busy = deps({ readDirect: async () => ({ kind: 'throttled', retryAfterS: 3 }) });
    const throttled = await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}`, { 'x-botmux-read-reason': 'arrival' }), busy.value);
    expect(throttled.status).toBe(429);
    expect(throttled.headers).toMatchObject({ 'x-botmux-throttled': '1', 'retry-after': '3' });
  });

  it('writes one ledger line per read', async () => {
    const { value, ledger } = deps({ readDirect: async () => ok({ code: 230002, msg: 'bot not in chat' }) });
    await handlePluginLarkRead(request(`/open-apis/im/v1/chats/${chat}`, { 'x-botmux-read-reason': 'refresh' }), value);
    expect(ledger).toEqual([expect.objectContaining({ plugin: 'reader', route: 'GET /open-apis/im/v1/chats/{chat_id}',
      reason: 'refresh', status: 200, code: 230002 })]);
  });

  it('streams a file through HTTP as it came', async () => {
    const server = createServer((req, res) => {
      void handlePluginLarkRead(req, deps({
        chatOfMessage: async () => chat,
        readDirect: async () => ({ kind: 'response', response: { status: 206,
          headers: { 'content-type': 'image/png', 'content-range': 'bytes 0-2/10', 'content-disposition': 'attachment' },
          body: Readable.from([Buffer.from('abc')]) } }),
      }).value).then(result => writeHostApiResult(res, result));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise(resolve => server.close(resolve)));
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/api/plugins/lark/v1/open-apis/im/v1/messages/om_f/resources/k?type=image`, {
      headers: { authorization: `Bearer ${token}`, 'x-botmux-plugin': 'reader', 'x-lark-app-id': appId, range: 'bytes=0-2' },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 0-2/10');
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(await response.text()).toBe('abc');
  });
});

describe('the direct read', () => {
  /** The bot's real SDK client over a faked shared axios instance. */
  function fakeFeishu(answer: (config: any) => { status: number; data: unknown; headers?: Record<string, string> }) {
    const base = (Lark as unknown as { defaultHttpInstance: { request(config: any): Promise<any> } }).defaultHttpInstance;
    const calls: any[] = [];
    vi.spyOn(base, 'request').mockImplementation(async (config: any) => {
      if (String(config.url).includes('/auth/v3/')) return { code: 0, tenant_access_token: 't-fixture', expire: 7200 };
      calls.push(config);
      const { status, data, headers = {} } = answer(config);
      const valid = config.validateStatus ? config.validateStatus(status) : status < 300;
      if (!valid) throw Object.assign(new Error('fail'), { response: { status, data, headers } });
      return config.$return_headers ? { data, headers } : data;
    });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' } as never);
    __testOnly_resetLarkGate();
    return calls;
  }

  it('uses the selected tenant SDK and its own recall ledger for linked documents', async () => {
    const mid = 'om_doc_sdk';
    const source = '/open-apis/im/v1/messages/' + mid;
    const path = '/open-apis/docx/v1/documents/Plan/raw_content';
    const calls = fakeFeishu(config => ({ status: 200, data: { code: 0, data:
      config.url.includes(source) ? { items: [{ message_id: mid, chat_id: chat, deleted: false,
        msg_type: 'text', body: { content: JSON.stringify({ text: 'https://docs.feishu.cn/docx/Plan' }) } }] }
        : { content: 'fixture text' } } }));
    const host = hostApiDeps();
    const { value } = deps({
      documentSource: host.documentSource, readDirect: host.readDirect,
      grant: () => readGrant({ chats: [chat] }, ['lark.read', 'lark.read.documents']),
    });
    const read = () => handlePluginLarkRead(request(path + '?botmux_source_message_id=' + mid,
      { 'x-botmux-plugin': 'feishu-mirror', 'x-botmux-read-reason': 'repair' }), value);
    new LarkTurnRecall(config.session.dataDir, 'cli_other').recall(chat, mid);
    expect(await read()).toMatchObject({ status: 200, body: { data: { content: 'fixture text' } } });
    expect(calls.map(call => call.url.slice(call.url.indexOf('/open-apis/')))).toEqual([
      source + '?card_msg_content_type=user_card_content', path, source + '?card_msg_content_type=user_card_content',
    ]);
    expect(calls.every(call => call.method.toUpperCase() === 'GET')).toBe(true);
    new LarkTurnRecall(config.session.dataDir, appId).recall(chat, mid);
    expect((await read()).status).toBe(403);
    expect(calls.filter(call => call.url.endsWith(path))).toHaveLength(1);
  });

  it('keeps a Feishu error status and body instead of throwing, once, without retrying', async () => {
    const calls = fakeFeishu(() => ({ status: 400, data: { code: 230001, msg: 'bad' }, headers: { 'x-ogw-ratelimit-limit': '5' } }));
    const read = await readFeishuDirect({ appId, path: `/open-apis/im/v1/chats/${chat}`, query: {}, search: 'a=1' },
      { stream: false, waiting: true });
    expect(read).toMatchObject({ kind: 'response', response: { status: 400, body: { code: 230001, msg: 'bad' },
      headers: { 'x-ogw-ratelimit-limit': '5' } } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`/open-apis/im/v1/chats/${chat}?a=1`);
  });

  it('a network failure is unreachable; a waiting reader is not retried', async () => {
    const base = (Lark as unknown as { defaultHttpInstance: { request(config: any): Promise<any> } }).defaultHttpInstance;
    let attempts = 0;
    vi.spyOn(base, 'request').mockImplementation(async (config: any) => {
      if (String(config.url).includes('/auth/v3/')) return { code: 0, tenant_access_token: 't-fixture', expire: 7200 };
      attempts++;
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' } as never);
    __testOnly_resetLarkGate();
    expect(await readFeishuDirect({ appId, path: `/open-apis/im/v1/chats/${chat}`, query: {}, search: '' },
      { stream: false, waiting: true })).toMatchObject({ kind: 'unreachable' });
    expect(attempts).toBe(1);
  });

  it('a background read that would wait at the rate gate is told to come back', async () => {
    vi.stubEnv('BOTMUX_LARK_QPS', '1');
    fakeFeishu(() => ({ status: 200, data: { code: 0, data: {} } }));
    const read = (waiting: boolean) => readFeishuDirect({ appId, path: `/open-apis/im/v1/chats/${chat}`, query: {}, search: '' },
      { stream: false, waiting });
    expect((await read(false)).kind).toBe('response');
    expect(await read(false)).toMatchObject({ kind: 'throttled' });
  });
});

describe('scope needs positive proof', () => {
  it('a successful message answer without a chat is withheld', async () => {
    const { value } = deps({ readDirect: async () => ok({ code: 0, data: { items: [{ message_id: 'om_a' }] } }) });
    expect((await handlePluginLarkRead(request('/open-apis/im/v1/messages/om_a'), value)).headers['x-botmux-denied']).toBe('scope');
  });

  it('a chat list answer naming another chat is withheld', async () => {
    const { value } = deps({ readDirect: async () => ok({ code: 0, data: { items: [{ message_id: 'om_a', chat_id: outside }] } }) });
    const result = await handlePluginLarkRead(request(`/open-apis/im/v1/messages?container_id_type=chat&container_id=${chat}`), value);
    expect(result.status).toBe(403);
  });

  it('an error answer proves nothing and needs nothing', async () => {
    const { value } = deps({ readDirect: async () => ok({ code: 230011, msg: 'recalled' }) });
    expect((await handlePluginLarkRead(request('/open-apis/im/v1/messages/om_a'), value)).status).toBe(200);
  });
});

describe('the direct read, wire and gate', () => {
  function fakeFeishu(answer: (config: any) => { status: number; data: string }) {
    const base = (Lark as unknown as { defaultHttpInstance: { request(config: any): Promise<any> } }).defaultHttpInstance;
    const calls: any[] = [];
    vi.spyOn(base, 'request').mockImplementation(async (config: any) => {
      if (String(config.url).includes('/auth/v3/')) return { code: 0, tenant_access_token: 't-fixture', expire: 7200 };
      calls.push(config);
      const { status, data } = answer(config);
      config.validateStatus?.(status);
      return { data, headers: { 'content-type': 'application/json' } };
    });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' } as never);
    __testOnly_resetLarkGate();
    return calls;
  }

  it('hands back Feishu\'s bytes as they came', async () => {
    const wire = '{"code":0,   "data":{"chat_id":"oc_fixture_in"}}';
    fakeFeishu(() => ({ status: 200, data: wire }));
    const read = await readFeishuDirect({ appId, path: `/open-apis/im/v1/chats/${chat}`, query: {}, search: '' }, { stream: false, waiting: true });
    expect(read.kind === 'response' && read.response.raw?.toString()).toBe(wire);
  });

  it('counts Feishu 5xx at the gate like any BotMux call, and still answers with it', async () => {
    vi.stubEnv('BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD', '2');
    fakeFeishu(() => ({ status: 503, data: '{"code":-1,"msg":"busy"}' }));
    const read = () => readFeishuDirect({ appId, path: `/open-apis/im/v1/chats/${chat}`, query: {}, search: '' }, { stream: false, waiting: true });
    expect(await read()).toMatchObject({ kind: 'response', response: { status: 503 } });
    expect(await read()).toMatchObject({ kind: 'response', response: { status: 503 } });
    // The gate's circuit opened on those failures.
    expect(await read()).toMatchObject({ kind: 'throttled' });
  });

  it('a read server\'s page token is translated, never sent to Feishu', async () => {
    const calls = fakeFeishu(() => ({ status: 200, data: '{"code":0,"data":{"items":[],"has_more":false}}' }));
    const token = encodePageToken({ v: 1, ct: 'chat', cid: chat, sort: 'ByCreateTimeAsc', t: 5_000, g: [], st: null, et: null, ps: 5 });
    const search = `container_id_type=chat&container_id=${chat}&page_token=${token}`;
    await readFeishuDirect({ appId, path: '/open-apis/im/v1/messages', query: Object.fromEntries(new URLSearchParams(search)), search },
      { stream: false, waiting: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).not.toContain('bmx1.');
    expect(calls[0].url).toContain('start_time=5');
  });
});

describe('review round 2: the absolute deadline', () => {
  it('a read waiting in the gate\'s queue stops at its deadline', async () => {
    vi.stubEnv('BOTMUX_LARK_QPS', '1');
    const base = (Lark as unknown as { defaultHttpInstance: { request(config: any): Promise<any> } }).defaultHttpInstance;
    vi.spyOn(base, 'request').mockImplementation(async (config: any) => {
      if (String(config.url).includes('/auth/v3/')) return { code: 0, tenant_access_token: 't-fixture', expire: 7200 };
      config.validateStatus?.(200);
      return { data: '{"code":0,"data":{}}', headers: {} };
    });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' } as never);
    __testOnly_resetLarkGate();
    const read = (ms: number) => readFeishuDirect({ appId, path: `/open-apis/im/v1/chats/${chat}`, query: {}, search: '' },
      { stream: false, waiting: true, budget: { deadlineAt: Date.now() + ms } });
    expect((await read(5000)).kind).toBe('response');
    const started = Date.now();
    expect(await read(300)).toMatchObject({ kind: 'deadline' });
    expect(Date.now() - started).toBeLessThan(800);
  });

  it('a passed deadline is a 504, and the file scope lookup gets the budget', async () => {
    const lookups: unknown[] = [];
    const { value } = deps({
      readDirect: async () => ({ kind: 'deadline' }),
      chatOfMessage: async (_app, _message, budget) => { lookups.push(budget); return chat; },
    });
    const result = await handlePluginLarkRead(request('/open-apis/im/v1/messages/om_f/resources/k?type=file'), value);
    expect(result.status).toBe(504);
    expect(lookups[0]).toMatchObject({ deadlineAt: expect.any(Number) });
  });

  it('a file read Feishu answers with 5xx counts at the gate', async () => {
    vi.stubEnv('BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD', '2');
    const base = (Lark as unknown as { defaultHttpInstance: { request(config: any): Promise<any> } }).defaultHttpInstance;
    vi.spyOn(base, 'request').mockImplementation(async (config: any) => {
      if (String(config.url).includes('/auth/v3/')) return { code: 0, tenant_access_token: 't-fixture', expire: 7200 };
      config.validateStatus?.(503);
      return { data: Readable.from(['busy']), headers: {} };
    });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' } as never);
    __testOnly_resetLarkGate();
    const read = () => readFeishuDirect({ appId, path: '/open-apis/im/v1/messages/om_f/resources/k', query: {}, search: 'type=file' },
      { stream: true, waiting: true });
    expect(await read()).toMatchObject({ kind: 'response', response: { status: 503 } });
    expect(await read()).toMatchObject({ kind: 'response', response: { status: 503 } });
    expect(await read()).toMatchObject({ kind: 'throttled' });
  });
});
