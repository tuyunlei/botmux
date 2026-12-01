/**
 * What a read server can do to the host's readers, and what it must not:
 * make a reader miss its deadline, cut a file short, hand back something a
 * direct read would not, see a chat it may not serve, or keep the breaker
 * from doing its job.
 */
import './helpers/require-fenced-data-dir.js';
import type { AddressInfo } from 'node:net';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { readPluginGrants, type PluginGrant } from '../src/core/plugins/grants.js';
import { BREAKER_FAILURES, BREAKER_OPEN_MS, createLarkReadRouter, gapReceiver, type ReadRouterDeps, type ReadServer } from '../src/core/plugins/lark/read-router.js';
import { createCliRelayRouter } from '../src/core/plugins/lark/relay.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { setLarkReadRouter, withLarkReadDeadline, wrapLarkHttpInstance } from '../src/im/lark/transport/hooks.js';
import { probeAxiosError, sdkAxios, type FakeFeishuReply } from './helpers/lark-axios.js';

const appId = 'cli_fixture_failures';
const chat = 'oc_fixture_a';
const other = 'oc_fixture_b';
const token = 'fixture-token';
const GAP = 'host.delivery.gap_v1';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); setLarkReadRouter(undefined); });

const grant = (rules: object[]): PluginGrant => readPluginGrants({ p: rules }, isEventType)!.p!;
const answer = (items: unknown[] = [{ message_id: 'om_a', chat_id: chat }]) => ({ code: 0, msg: 'success', data: { items, has_more: false } });

function feishu(reply: (config: any) => FakeFeishuReply = () => ({ status: 200, data: answer([{ message_id: 'om_direct', chat_id: chat }]) })) {
  const { instance, calls } = sdkAxios(reply);
  return { client: wrapLarkHttpInstance(appId, instance), configs: calls, instance };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
  return (server.address() as AddressInfo).port;
}

/** A read server whose handler the test writes. */
async function plugin(handle: (url: string, res: ServerResponse, closed: Promise<void>) => void) {
  const urls: string[] = [];
  const server = createServer((req, res) => {
    urls.push(req.url!);
    const closed = new Promise<void>(resolve => res.on('close', () => resolve()));
    handle(req.url!, res, closed);
  });
  return { port: await listen(server), urls };
}

const serverOf = (overrides: Partial<ReadServer> = {}): ReadServer => ({
  pluginId: 'reader', basePath: '/r', grant: grant([{ scope: { chats: [chat] }, capabilities: ['lark.read.serve'] }]),
  receivesGaps: () => true,
  routes: ['GET /open-apis/im/v1/messages', 'GET /open-apis/im/v1/messages/{message_id}',
    'GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}', 'GET /open-apis/im/v1/chats/{chat_id}'],
  ...overrides,
});

function route(port: number | undefined, overrides: Partial<ReadRouterDeps> = {}) {
  const value = createLarkReadRouter({
    servers: () => [serverOf()], service: () => port === undefined ? undefined : { port, token },
    locateChat: () => chat, hostHeaders: () => ({}), reserveMs: () => 5000,
    fetch: (url, init) => loopbackFetch(url, init), report: () => {},
    ...overrides,
  });
  setLarkReadRouter(value);
  return value;
}

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

describe('one deadline', () => {
  it('a hung read server still leaves the caller time for Feishu inside an enclosing deadline', async () => {
    const reads = await plugin(() => { /* never answers */ });
    route(reads.port);
    const { client, configs } = feishu();
    const started = Date.now();
    const body = await withLarkReadDeadline(Date.now() + 600, undefined,
      () => client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_direct' }));
    expect(body).toEqual(answer([{ message_id: 'om_direct', chat_id: chat }]));
    expect(Date.now() - started).toBeLessThan(600);
    expect(configs[0].timeout).toBeLessThanOrEqual(300);
  });

  it('a caller that gives up is cancelled, never retried directly, and is not a server failure', async () => {
    const reads = await plugin(() => { /* never answers */ });
    const router = route(reads.port);
    const { client, configs } = feishu();
    const controller = new AbortController();
    const pending = client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_x', signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(configs).toEqual([]);
    expect(router.counts(appId)).toMatchObject({ read_server_cancelled: 1 });
    expect(router.counts(appId).read_server_timeout).toBeUndefined();
  });

  it('the CLI gives the daemon only what is left after a direct read here', async () => {
    let posted: any;
    setLarkReadRouter(createCliRelayRouter({
      mayServe: () => true, turnMessage: () => undefined, consumer: () => 'cli:history', reserveMs: () => 5000,
      post: (_app, _path, body) => {
        posted = JSON.parse(body);
        return Promise.resolve(new Response(JSON.stringify(answer()), { headers: { 'content-type': 'application/json', 'x-botmux-relay': '1' } }));
      },
    }));
    const { client } = feishu();
    await withLarkReadDeadline(Date.now() + 2000, undefined, () => client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' }));
    expect(posted.deadlineMs).toBeGreaterThan(500);
    expect(posted.deadlineMs).toBeLessThanOrEqual(1000);
  });
});

describe('files', () => {
  it('a transfer may outlast the time to the first byte', async () => {
    const reads = await plugin((_url, res) => {
      res.writeHead(206, { 'content-type': 'image/png', 'content-range': 'bytes 0-5/6' });
      res.write('abc');
      setTimeout(() => res.end('def'), 500);
    });
    route(reads.port, { reserveMs: () => 700 });
    const { client, configs } = feishu();
    const stream = await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_f/resources/k?type=image',
      responseType: 'stream', timeout: 1000 }) as Readable;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('abcdef');
    expect(configs).toEqual([]);
  });

  it('closing the stream cancels the transfer at the read server', async () => {
    let closed!: Promise<void>;
    const reads = await plugin((_url, res, gone) => {
      closed = gone;
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write('first');
    });
    route(reads.port);
    const { client } = feishu();
    const stream = await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_f/resources/k?type=file',
      responseType: 'stream' }) as Readable;
    await new Promise(resolve => stream.once('data', resolve));
    stream.destroy();
    await expect(Promise.race([closed.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('open'), 1000))]))
      .resolves.toBe('closed');
  });
});

describe('what the caller gets is what a direct read gives', () => {
  it('the wire bytes, through the SDK\'s response interceptors', async () => {
    const wire = '{"code":0,  "msg":"success","data":{"items":[{"message_id":"om_a","chat_id":"oc_fixture_a"}]}}';
    const reads = await plugin((_url, res) => json(res, wire));
    route(reads.port);
    const { client, instance } = feishu();
    let seenByInterceptor = 0;
    instance.interceptors.response.use((response: unknown) => { seenByInterceptor++; return response; });
    const text = await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a', responseType: 'text' });
    expect(text).toBe(wire);
    expect(seenByInterceptor).toBe(1);
  });

  it('a success envelope without data is not an answer', async () => {
    const reads = await plugin((_url, res) => json(res, { code: 0, msg: 'success' }));
    const router = route(reads.port);
    const { client, configs } = feishu();
    const body = await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(body.data.items[0].message_id).toBe('om_direct');
    expect(configs).toHaveLength(1);
    expect(router.counts(appId)).toMatchObject({ read_server_rejected: 1 });
  });

  it('Feishu unreachable behind the read server is axios\'s own network error', async () => {
    const reads = await plugin((_url, res) => { res.writeHead(502, { 'x-mirror-upstream': 'unreachable', 'content-type': 'application/json' }); res.end('{}'); });
    route(reads.port);
    const { client } = feishu();
    const error = await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(await probeAxiosError(client));
    expect(error).toMatchObject({ code: 'ERR_NETWORK' });
  });
});

describe('scope before anything is sent', () => {
  it('a message the host cannot place goes only to a server of every chat', async () => {
    const reads = await plugin((_url, res) => json(res, answer()));
    route(reads.port, { locateChat: () => undefined });
    const { client, configs } = feishu();
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_unknown' });
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_unknown/resources/k?type=file', responseType: 'stream' });
    expect(reads.urls).toEqual([]);
    expect(configs).toHaveLength(2);
    route(reads.port, { locateChat: () => undefined,
      servers: () => [serverOf({ grant: grant([{ scope: { chats: 'all' }, capabilities: ['lark.read.serve'] }]) })] });
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_unknown' });
    expect(reads.urls).toHaveLength(1);
  });

  it('gaps must be granted for the same chats as serving', () => {
    const rules = grant([
      { events: [GAP], scope: { chats: [chat] }, capabilities: ['observe'] },
      { scope: { chats: [chat, other] }, capabilities: ['lark.read.serve'] },
    ]);
    const receives = gapReceiver(rules, true, GAP);
    expect(receives({ kind: 'chats', ids: [chat] })).toBe(true);
    expect(receives({ kind: 'chats', ids: [other] })).toBe(false);
    expect(receives({ kind: 'unknown' })).toBe(false);
    expect(gapReceiver(rules, false, GAP)({ kind: 'chats', ids: [chat] })).toBe(false);
  });
});

describe('the breaker', () => {
  it('a success that started before it opened does not close it', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reads = await plugin((url, res) => {
      if (url.includes('om_slow')) void held.then(() => json(res, answer()));
      else json(res, 'not json at all');
    });
    route(reads.port);
    const { client } = feishu();
    const slow = client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_slow' });
    await new Promise(resolve => setTimeout(resolve, 30));
    for (let i = 0; i < BREAKER_FAILURES; i++) await client.request({ method: 'get', url: `/open-apis/im/v1/messages/om_bad${i}` });
    release();
    await slow;
    const before = reads.urls.length;
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_after' });
    expect(reads.urls.length).toBe(before);
  });

  it('after the blackout exactly one read probes', async () => {
    let now = 1_000_000;
    let healthy = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const reads = await plugin((_url, res) => {
      if (!healthy) { json(res, 'nope'); return; }
      void held.then(() => json(res, answer()));
    });
    route(reads.port, { now: () => now });
    const { client } = feishu();
    for (let i = 0; i < BREAKER_FAILURES; i++) await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    now += BREAKER_OPEN_MS;
    healthy = true;
    const before = reads.urls.length;
    const probe = client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    await new Promise(resolve => setTimeout(resolve, 30));
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(reads.urls.length).toBe(before + 1);
    release();
    await probe;
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(reads.urls.length).toBe(before + 2);
  });

  it('a read server that is not running counts as a failure', async () => {
    const router = route(undefined);
    const { client } = feishu();
    for (let i = 0; i < BREAKER_FAILURES + 1; i++) await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(router.counts(appId)).toMatchObject({ read_server_unavailable: BREAKER_FAILURES, read_server_circuit_open: 1 });
  });
});

describe('while the host\'s own record may be incomplete', () => {
  it('no read is routed', async () => {
    const reads = await plugin((_url, res) => json(res, answer()));
    let pending = true;
    route(reads.port, { suspended: () => pending });
    const { client, configs } = feishu();
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(reads.urls).toEqual([]);
    expect(configs).toHaveLength(1);
    pending = false;
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(reads.urls).toHaveLength(1);
  });
});

describe('interceptors see one request and one answer', () => {
  it('a fallback to Feishu never shows the response interceptors a synthetic failure', async () => {
    route(undefined);
    const { client, instance, configs } = feishu();
    let rejected = 0;
    let requests = 0;
    instance.interceptors.request.use((config: unknown) => { requests++; return config; });
    instance.interceptors.response.use((response: unknown) => response, (error: unknown) => { rejected++; throw error; });
    const body = await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_direct' });
    expect(body.data.items[0].message_id).toBe('om_direct');
    expect(rejected).toBe(0);
    expect(requests).toBe(1);
    expect(configs).toHaveLength(1);
  });

  it('the read server gets the request as the request interceptors left it', async () => {
    const reads = await plugin((_url, res) => json(res, answer()));
    route(reads.port);
    const { client, instance } = feishu();
    instance.interceptors.request.use((config: any) => { config.params = { ...config.params, user_id_type: 'union_id' }; return config; });
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(reads.urls[0]).toContain('user_id_type=union_id');
  });

  it('an error answer runs the request interceptors once, with no extra request', async () => {
    const reads = await plugin((_url, res) => json(res, { code: 230002, msg: 'no' }, 400));
    route(reads.port);
    const { client, instance } = feishu();
    let requests = 0;
    instance.interceptors.request.use((config: unknown) => { requests++; return config; });
    await expect(client.request({ method: 'get', url: `/open-apis/im/v1/chats/${chat}` })).rejects.toMatchObject({ response: { status: 400 } });
    expect(requests).toBe(1);
  });
});

describe('no grant, no change', () => {
  it('without a read server nothing is drained, scanned or suspended', async () => {
    let touched = 0;
    route(undefined, { servers: () => [], beforeRoute: () => { touched++; }, suspended: () => { touched++; return false; } });
    const { client } = feishu();
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_a' });
    expect(touched).toBe(0);
  });

  it('CardKit card bookkeeping happens only when an exchange observer wants the bot', async () => {
    const { onLarkExchange, setLarkCardStore } = await import('../src/im/lark/transport/hooks.js');
    const remembered: string[] = [];
    setLarkCardStore({ remember: (_app, card) => { remembered.push(card); }, messageOf: () => undefined });
    const { client } = feishu(() => ({ status: 200, data: { code: 0, data: { card_id: 'card_x' } } }));
    await client.request({ method: 'post', url: '/open-apis/cardkit/v1/cards/id_convert', data: { message_id: 'om_card' } });
    expect(remembered).toEqual([]);
    cleanup.push(onLarkExchange(() => {}, id => id === appId));
    await client.request({ method: 'post', url: '/open-apis/cardkit/v1/cards/id_convert', data: { message_id: 'om_card' } });
    expect(remembered).toEqual(['card_x']);
  });
});

describe('review round 2', () => {
  it('a message route takes its chat from the message, not from a container in its query', async () => {
    const reads = await plugin((_url, res) => json(res, answer()));
    route(reads.port, { locateChat: () => other });
    const { client } = feishu();
    await client.request({ method: 'get', url: `/open-apis/im/v1/messages/om_a?container_id_type=chat&container_id=${chat}` });
    expect(reads.urls).toEqual([]);
  });

  it('a list answer without items is not an answer', async () => {
    const reads = await plugin((_url, res) => json(res, { code: 0, msg: 'success', data: { has_more: false } }));
    const router = route(reads.port);
    const { client, configs } = feishu();
    await client.request({ method: 'get', url: `/open-apis/im/v1/messages?container_id_type=chat&container_id=${chat}` });
    expect(configs).toHaveLength(1);
    expect(router.counts(appId)).toMatchObject({ read_server_rejected: 1 });
  });

  it('a text read still gives its exchange the JSON, with its chat', async () => {
    const { onLarkExchange, withLiveLarkRead } = await import('../src/im/lark/transport/hooks.js');
    const reads = await plugin((_url, res) => json(res, answer()));
    route(reads.port);
    const records: Array<{ chatId?: string; response: unknown }> = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    const { client } = feishu(() => ({ status: 200, data: answer([{ message_id: 'om_t', chat_id: chat }]) }));
    const text = await withLiveLarkRead(() => client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_t', responseType: 'text' }));
    expect(typeof text).toBe('string');
    expect(records[0]).toMatchObject({ chatId: chat, response: { code: 0 } });
  });

  it('a thread page that crosses the position is asked again, cut after the last row needed', async () => {
    const { encodePageToken } = await import('../src/im/lark/transport/page-token.js');
    route(undefined);
    const rows = Array.from({ length: 6 }, (_, n) => ({ message_id: `om_${n}`, create_time: String(1000 + n), chat_id: chat }));
    const { client, configs } = feishu(config => {
      const params = new URL(config.url, 'http://x').searchParams;
      const size = Number(params.get('page_size'));
      return { status: 200, data: { code: 0, data: { items: rows.slice(0, size), has_more: true, page_token: `after_${size}` } } };
    });
    const token = encodePageToken({ v: 1, ct: 'thread', cid: 'omt_x', sort: 'ByCreateTimeAsc', t: 1001, g: ['om_1'], st: null, et: null, ps: 2 });
    const body = await client.request({ method: 'get',
      url: `/open-apis/im/v1/messages?container_id_type=thread&container_id=omt_x&sort_type=ByCreateTimeAsc&page_size=2&page_token=${token}` });
    expect(body.data.items.map((item: { message_id: string }) => item.message_id)).toEqual(['om_2', 'om_3']);
    // Feishu's cursor of the cut page: right after om_3.
    expect(body.data.page_token).toBe('after_4');
    expect(new URL(configs.at(-1).url, 'http://x').searchParams.get('page_size')).toBe('4');
  });

  it('a token is refused for a request with another window', async () => {
    const { encodePageToken } = await import('../src/im/lark/transport/page-token.js');
    route(undefined);
    const { client, configs } = feishu();
    const token = encodePageToken({ v: 1, ct: 'chat', cid: chat, sort: 'ByCreateTimeDesc', t: 5_000, g: [], st: 1, et: null, ps: 2 });
    await expect(client.request({ method: 'get',
      url: `/open-apis/im/v1/messages?container_id_type=chat&container_id=${chat}&sort_type=ByCreateTimeDesc&page_size=2&start_time=2&page_token=${token}` }))
      .rejects.toMatchObject({ response: { status: 400 } });
    expect(configs).toEqual([]);
  });
});
