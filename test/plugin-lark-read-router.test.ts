/**
 * F4: the plugin that serves a bot's reads answers them in Feishu's shape.
 * Claimed reads go to it at once; whenever it cannot answer properly the
 * host reads Feishu directly with the time it kept back.
 */
import './helpers/require-fenced-data-dir.js';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { registerBot } from '../src/bot-registry.js';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { readPluginGrants, type PluginGrant } from '../src/core/plugins/grants.js';
import { readLarkReadsContribution } from '../src/core/plugins/lark/contract.js';
import { handlePluginLarkRead, type HostApiDeps } from '../src/core/plugins/lark/host-api.js';
import { installPluginLarkReads } from '../src/core/plugins/lark/install.js';
import { decodePageToken, encodePageToken } from '../src/im/lark/transport/page-token.js';
import { probeAxiosError, sdkAxios, type FakeFeishuReply } from './helpers/lark-axios.js';
import { BREAKER_FAILURES, BREAKER_OPEN_MS, createLarkReadRouter, type ReadRouterDeps, type ReadServer } from '../src/core/plugins/lark/read-router.js';
import { createCliRelayRouter } from '../src/core/plugins/lark/relay.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import {
  onLarkExchange, setLarkReadRouter, withLarkReadDeadline, withLiveLarkRead, withSeenMessages, withUnroutedLarkRead,
  wrapLarkHttpInstance,
  type LarkExchange, type LarkGet,
} from '../src/im/lark/transport/hooks.js';
// @ts-expect-error plain JS example plugin
import { createLarkReadServer } from '../examples/lark-read-server/service/server.js';

const appId = 'cli_fixture_reads';
const chat = 'oc_fixture_served';
const outside = 'oc_fixture_outside';
const token = 'fixture-service-token';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  setLarkReadRouter(undefined);
  vi.restoreAllMocks();
});

const grant = (rules: object[]): PluginGrant => readPluginGrants({ p: rules }, isEventType)!.p!;
const serveGrant = (chats: string[] = [chat]) => grant([{ scope: { chats }, capabilities: ['lark.read', 'lark.read.serve'] }]);

/** The SDK's real axios over a fake Feishu; `configs` are the requests that reached Feishu. */
function feishu(answer: (config: any) => FakeFeishuReply | Promise<FakeFeishuReply> = () => ({ status: 200, data: { code: 0, msg: 'success', data: { items: [] } } })) {
  const { instance, calls } = sdkAxios(answer);
  return { client: wrapLarkHttpInstance(appId, instance), configs: calls, instance };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise(resolve => server.close(resolve)));
  return (server.address() as AddressInfo).port;
}

/** A plugin service whose answer the test writes. Records each request. */
async function plugin(answer: (req: { url: string; headers: Record<string, any> }) =>
  { status: number; body?: unknown; headers?: Record<string, string>; hang?: boolean; raw?: string }) {
  const requests: Array<{ url: string; headers: Record<string, any> }> = [];
  const server = createServer((req, res) => {
    const seen = { url: req.url!, headers: req.headers };
    requests.push(seen);
    const reply = answer(seen);
    if (reply.hang) return;
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    res.end(reply.raw ?? JSON.stringify(reply.body));
  });
  return { port: await listen(server), requests };
}

const server = (overrides: Partial<ReadServer> = {}): ReadServer => ({
  pluginId: 'reader', basePath: '/botmux/lark/v1', grant: serveGrant(), receivesGaps: () => true,
  routes: ['GET /open-apis/im/v1/messages', 'GET /open-apis/im/v1/messages/{message_id}', 'GET /open-apis/im/v1/chats/{chat_id}'],
  ...overrides,
});

function router(port: number | undefined, overrides: Partial<ReadRouterDeps> = {}) {
  const lines: string[] = [];
  const value = createLarkReadRouter({
    servers: () => [server()],
    service: () => port === undefined ? undefined : { port, token },
    locateChat: () => chat,
    hostHeaders: () => ({ 'x-botmux-host': 'http://127.0.0.1:1', 'x-botmux-ingress': 'state=connected; since=1; inbound=2' }),
    reserveMs: () => 5000,
    fetch: (url, init) => loopbackFetch(url, init),
    report: (_app, line) => { lines.push(line); },
    ...overrides,
  });
  setLarkReadRouter(value);
  return { value, lines };
}

const chatList = `/open-apis/im/v1/messages?container_id_type=chat&container_id=${chat}&sort_type=ByCreateTimeDesc&page_size=20`;
const feishuAnswer = (items: unknown[] = [{ message_id: 'om_a', chat_id: chat }]) => ({ code: 0, msg: 'success', data: { items, has_more: false } });

describe('without a read server', () => {
  it('sends exactly the requests the caller made, with the same results', async () => {
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code' } as never);
    installPluginLarkReads({ ipcRoute: () => {} });
    const { client, instance } = feishu(config => config.method === 'post'
      ? { status: 200, data: { code: 0, data: { message_id: 'om_new', chat_id: chat } } }
      : { status: 200, data: feishuAnswer() });
    const configs: unknown[] = [];
    const original = instance.request.bind(instance);
    instance.request = (config: unknown) => { configs.push(config); return original(config); };
    const calls = [
      { method: 'get', url: chatList },
      { method: 'get', url: '/open-apis/im/v1/messages/om_a', params: { user_id_type: 'open_id' } },
      { method: 'post', url: '/open-apis/im/v1/messages', params: { receive_id_type: 'chat_id' }, data: { receive_id: chat } },
      { method: 'get', url: `/open-apis/im/v1/chats/${chat}` },
    ];
    const results = [];
    for (const call of calls) results.push(await withSeenMessages(['om_t'], () => client.request(call)));
    // The very config objects reached the SDK's instance, in order, untouched.
    expect(configs).toHaveLength(calls.length);
    configs.forEach((config, index) => expect(config).toBe(calls[index]));
    expect(results[0]).toEqual(feishuAnswer());
    expect(results[2]).toEqual({ code: 0, data: { message_id: 'om_new', chat_id: chat } });
  });
});

describe('claimed reads', () => {
  it('go to the plugin at once, with trigger messages, deadline, ingress and the service token', async () => {
    const reads = await plugin(() => ({ status: 200, body: feishuAnswer(), headers: { 'x-mirror-served': 'local' } }));
    const { value } = router(reads.port);
    const { client, configs } = feishu();
    const body = await withSeenMessages(['om_t1'], () => client.request({ method: 'get', url: chatList }));
    expect(body).toEqual(feishuAnswer());
    expect(configs).toEqual([]);
    expect(reads.requests[0]!.url).toBe(`/botmux/lark/v1${chatList}`);
    expect(reads.requests[0]!.headers).toMatchObject({
      authorization: `Bearer ${token}`, 'x-lark-app-id': appId, 'x-botmux-seen': 'om_t1',
      'x-botmux-ingress': 'state=connected; since=1; inbound=2', 'x-botmux-host': 'http://127.0.0.1:1',
      'x-mirror-consumer': 'botmux:daemon',
    });
    // 15 s transport timeout, 5 s kept back for a direct read.
    expect(Number(reads.requests[0]!.headers['x-botmux-deadline-ms'])).toBeGreaterThan(9_000);
    expect(Number(reads.requests[0]!.headers['x-botmux-deadline-ms'])).toBeLessThanOrEqual(10_000);
    expect(value.counts(appId)).toMatchObject({ served_local: 1 });
  });

  it('carry trigger messages only inside withSeenMessages; nested takes the union; concurrent turns do not mix', async () => {
    const reads = await plugin(() => ({ status: 200, body: feishuAnswer() }));
    router(reads.port);
    const { client } = feishu();
    await client.request({ method: 'get', url: chatList });
    await withSeenMessages(['om_outer'], () => withSeenMessages(['om_inner'], () => client.request({ method: 'get', url: chatList })));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withSeenMessages(['om_turn_a'], async () => { await gate; return client.request({ method: 'get', url: `${chatList}&x=a` }); });
    const second = withSeenMessages(['om_turn_b'], () => client.request({ method: 'get', url: `${chatList}&x=b` }));
    await second;
    release();
    await first;
    const seen = (suffix: string) => reads.requests.find(request => request.url.endsWith(suffix))?.headers['x-botmux-seen'];
    expect(reads.requests[0]!.headers['x-botmux-seen']).toBeUndefined();
    expect(reads.requests[1]!.headers['x-botmux-seen']).toBe('om_outer,om_inner');
    expect(seen('x=a')).toBe('om_turn_a');
    expect(seen('x=b')).toBe('om_turn_b');
  });

  it('a live read never reaches the plugin; its answer is handed on as an exchange', async () => {
    const reads = await plugin(() => ({ status: 200, body: feishuAnswer() }));
    router(reads.port);
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    const { client, configs } = feishu(() => ({ status: 200, data: feishuAnswer([{ message_id: 'om_edit', chat_id: chat }]) }));
    await withLiveLarkRead(() => client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_edit' }));
    expect(reads.requests).toEqual([]);
    expect(configs).toHaveLength(1);
    expect(records).toEqual([expect.objectContaining({ operation: 'read', direct: 'live', messageId: 'om_edit', chatId: chat })]);
  });

  it('the runtime\'s own reads and user-token reads are not routed', async () => {
    const reads = await plugin(() => ({ status: 200, body: feishuAnswer() }));
    router(reads.port);
    const { client, configs } = feishu();
    await withUnroutedLarkRead(() => client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_x' }));
    await client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_y', headers: { Authorization: 'Bearer u-person' } });
    expect(reads.requests).toEqual([]);
    expect(configs).toHaveLength(2);
  });

  it('a Feishu business error from the plugin is the caller\'s answer', async () => {
    const reads = await plugin(() => ({ status: 400, body: { code: 230002, msg: 'bot not in chat' } }));
    router(reads.port);
    const { client, configs } = feishu();
    const error = await client.request({ method: 'get', url: `/open-apis/im/v1/chats/${chat}` }).catch((caught: unknown) => caught);
    // axios's own AxiosError with AxiosHeaders, as a direct read would throw.
    expect(error).toBeInstanceOf(await probeAxiosError(client));
    expect(error).toMatchObject({ code: 'ERR_BAD_REQUEST', response: { status: 400, data: { code: 230002, msg: 'bot not in chat' } } });
    expect(typeof (error as { response: { headers: { get?: unknown } } }).response.headers.get).toBe('function');
    expect(configs).toEqual([]);
  });
});

describe('when the plugin cannot answer, the caller sees a direct read', () => {
  const direct = feishuAnswer([{ message_id: 'om_direct', chat_id: chat }]);
  const cases: Array<[string, Parameters<typeof plugin>[0] | undefined, string]> = [
    ['service not online', undefined, 'read_server_unavailable'],
    ['answer not in Feishu shape', () => ({ status: 200, raw: '<html>oops</html>', headers: { 'content-type': 'text/html' } }), 'read_server_rejected'],
    ['JSON without a code', () => ({ status: 200, body: { items: [] } }), 'read_server_rejected'],
    ['a chat outside its scope', () => ({ status: 200, body: feishuAnswer([{ message_id: 'om_o', chat_id: outside }]) }), 'read_server_rejected'],
    ['it cannot reach the host', () => ({ status: 502, body: { code: -1 }, headers: { 'x-mirror-upstream': 'host-unreachable' } }), 'read_server_host_unreachable'],
  ];
  it.each(cases)('%s', async (_label, answer, counter) => {
    const reads = answer ? await plugin(answer) : undefined;
    const records: LarkExchange[] = [];
    cleanup.push(onLarkExchange(record => { records.push(record); }));
    const { value } = router(reads?.port);
    const { client, configs } = feishu(() => ({ status: 200, data: direct }));
    await expect(client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_direct' })).resolves.toEqual(direct);
    expect(configs).toHaveLength(1);
    expect(value.counts(appId)).toMatchObject({ [counter]: 1 });
    expect(records).toEqual([expect.objectContaining({ direct: 'fallback', operation: 'read' })]);
  });

  it('a slow plugin is dropped in time for the direct read', async () => {
    const reads = await plugin(() => ({ status: 200, hang: true }));
    const { value } = router(reads.port, { reserveMs: () => 300 });
    const { client, configs } = feishu(() => ({ status: 200, data: direct }));
    const started = Date.now();
    await expect(client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_direct', timeout: 600 })).resolves.toEqual(direct);
    expect(Date.now() - started).toBeLessThan(600);
    expect(configs[0].timeout).toBeGreaterThan(0);
    expect(configs[0].timeout).toBeLessThanOrEqual(300);
    expect(value.counts(appId)).toMatchObject({ read_server_timeout: 1 });
  });

  it('when the plugin says Feishu is unreachable, the caller gets a network error and no second read', async () => {
    const reads = await plugin(() => ({ status: 502, body: { code: -1 }, headers: { 'x-mirror-upstream': 'unreachable' } }));
    router(reads.port);
    const { client, configs } = feishu();
    await expect(client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_x' }))
      .rejects.toMatchObject({ isAxiosError: true, code: 'ERR_NETWORK' });
    expect(configs).toEqual([]);
  });

  it('five failures in a row open a breaker; after it a read is tried again', async () => {
    let now = 1_000_000;
    const reads = await plugin(() => ({ status: 200, raw: 'nope', headers: { 'content-type': 'text/plain' } }));
    const { value } = router(reads.port, { now: () => now });
    const { client } = feishu(() => ({ status: 200, data: direct }));
    const read = () => client.request({ method: 'get', url: '/open-apis/im/v1/messages/om_direct' });
    for (let i = 0; i < BREAKER_FAILURES; i++) await read();
    expect(reads.requests).toHaveLength(BREAKER_FAILURES);
    await read();
    expect(reads.requests).toHaveLength(BREAKER_FAILURES);
    expect(value.counts(appId)).toMatchObject({ read_server_circuit_open: 1 });
    now += BREAKER_OPEN_MS;
    await read();
    expect(reads.requests).toHaveLength(BREAKER_FAILURES + 1);
  });
});

describe('who serves', () => {
  it('nobody when two plugins serve the chat, or the server does not receive gaps', async () => {
    const reads = await plugin(() => ({ status: 200, body: feishuAnswer() }));
    const two = router(reads.port, { servers: () => [server(), server({ pluginId: 'other' })] });
    const { client } = feishu();
    await client.request({ method: 'get', url: chatList });
    expect(two.lines.some(line => line.includes('several_read_servers'))).toBe(true);
    const deaf = router(reads.port, { servers: () => [server({ receivesGaps: () => false })] });
    await client.request({ method: 'get', url: chatList });
    expect(deaf.lines.some(line => line.includes('no_gap_grant'))).toBe(true);
    expect(reads.requests).toEqual([]);
  });

  it('only for chats in its serve scope and routes it declared', async () => {
    const reads = await plugin(() => ({ status: 200, body: feishuAnswer() }));
    router(reads.port);
    const { client, configs } = feishu();
    await client.request({ method: 'get', url: `/open-apis/im/v1/chats/${outside}` });
    await client.request({ method: 'get', url: `/open-apis/im/v1/chats/${chat}/members` });
    expect(reads.requests).toEqual([]);
    expect(configs).toHaveLength(2);
  });

  it('appends spooled exchanges before it routes a read', async () => {
    const order: string[] = [];
    const reads = await plugin(() => { order.push('routed'); return { status: 200, body: feishuAnswer() }; });
    router(reads.port, { beforeRoute: () => { order.push('spool'); } });
    const { client } = feishu();
    await client.request({ method: 'get', url: chatList });
    expect(order[0]).toBe('spool');
    expect(order.at(-1)).toBe('routed');
  });
});

describe('continuation tokens', () => {
  const page = (items: unknown[], next?: string): FakeFeishuReply => ({ status: 200,
    data: { code: 0, msg: 'success', data: { items, has_more: !!next, ...(next ? { page_token: next } : {}) } } });
  const listUrl = (token: string, size = 2) =>
    `/open-apis/im/v1/messages?container_id_type=chat&container_id=${chat}&sort_type=ByCreateTimeDesc&page_size=${size}&page_token=${token}`;

  it('a server\'s page token is translated into a Feishu time window when the server is gone', async () => {
    const token = encodePageToken({ v: 1, ct: 'chat', cid: chat, sort: 'ByCreateTimeDesc', t: 1_700_000_005_500,
      g: ['om_tie_given'], st: 1_699_999_000, et: null, ps: 2 });
    router(undefined);
    const { client, configs } = feishu(config => configs.length === 1
      ? page([
        { message_id: 'om_newer', create_time: '1700000005900', chat_id: chat },
        { message_id: 'om_tie_given', create_time: '1700000005500', chat_id: chat },
        { message_id: 'om_tie_new', create_time: '1700000005500', chat_id: chat },
      ], 'feishu-next')
      : page([{ message_id: 'om_older', create_time: '1700000004000', chat_id: chat }], 'feishu-last'));
    const body = await client.request({ method: 'get', url: `${listUrl(token)}&start_time=1699999000` });
    const searches = configs.map(config => new URL(config.url, 'http://x').searchParams);
    expect(searches[0]!.get('end_time')).toBe('1700000005');
    expect(searches[0]!.get('start_time')).toBe('1699999000');
    expect(searches[0]!.get('page_token')).toBeNull();
    expect(searches[0]!.get('page_size')).toBe('2');
    expect(searches).toHaveLength(2);
    // Only the one row still missing is asked for next.
    expect(searches[1]!.get('page_size')).toBe('1');
    expect(searches[1]!.get('page_token')).toBe('feishu-next');
    expect(body.data.items.map((item: { message_id: string }) => item.message_id)).toEqual(['om_tie_new', 'om_older']);
    expect(body.data.page_token).toBe('feishu-last');
  });

  it('never returns more rows than the page size', async () => {
    const token = encodePageToken({ v: 1, ct: 'chat', cid: chat, sort: 'ByCreateTimeDesc', t: 1_700_000_005_000,
      g: [], st: null, et: null, ps: 2 });
    router(undefined);
    const { client } = feishu(config => {
      const size = Number(new URL(config.url, 'http://x').searchParams.get('page_size'));
      const rows = [1, 2, 3].map(n => ({ message_id: `om_${n}`, create_time: String(1_700_000_004_000 - n), chat_id: chat }));
      return page(rows.slice(0, size), 'more');
    });
    const body = await client.request({ method: 'get', url: listUrl(token) });
    expect(body.data.items).toHaveLength(2);
  });

  it('a thread relist that cannot reach the position fails, it does not look like the end', async () => {
    const token = encodePageToken({ v: 1, ct: 'thread', cid: 'omt_x', sort: 'ByCreateTimeAsc', t: 9_000_000_000_000,
      g: [], st: null, et: null, ps: 2 });
    router(undefined);
    const { client } = feishu(() => page([{ message_id: 'om_early', create_time: '1', chat_id: chat }], 'more'));
    await expect(client.request({ method: 'get',
      url: `/open-apis/im/v1/messages?container_id_type=thread&container_id=omt_x&sort_type=ByCreateTimeAsc&page_token=${token}` }))
      .rejects.toMatchObject({ response: { status: 503 } });
  });

  it('a token for another list is refused, and a token never reaches Feishu on any direct path', async () => {
    const token = encodePageToken({ v: 1, ct: 'chat', cid: 'oc_other_list', sort: 'ByCreateTimeDesc', t: 5, g: [], st: null, et: null, ps: 2 });
    const { client, configs } = feishu(() => page([]));
    // No router at all, a live read, and an unrouted read: none sends the token.
    await expect(client.request({ method: 'get', url: listUrl(token) })).rejects.toMatchObject({ response: { status: 400 } });
    const own = encodePageToken({ v: 1, ct: 'chat', cid: chat, sort: 'ByCreateTimeDesc', t: 5_000, g: [], st: null, et: null, ps: 2 });
    await withLiveLarkRead(() => client.request({ method: 'get', url: listUrl(own) }));
    await withUnroutedLarkRead(() => client.request({ method: 'get', url: listUrl(own) }));
    expect(configs.every(config => !String(config.url).includes('bmx1.'))).toBe(true);
    expect(configs).toHaveLength(2);
  });

  it('round-trips and rejects foreign tokens', () => {
    const token = { v: 1 as const, ct: 'thread' as const, cid: 'omt_x', sort: 'ByCreateTimeAsc' as const, t: 5, g: [], st: null, et: null, ps: 20 };
    expect(decodePageToken(encodePageToken(token))).toEqual(token);
    expect(decodePageToken('feishu-token')).toBeUndefined();
    expect(decodePageToken('bmx1.notjson')).toBeUndefined();
  });
});

describe('the CLI relay', () => {
  it('carries the turn\'s message only when the turn came from a message; no daemon → direct', async () => {
    const posted: any[] = [];
    let turn: string | undefined = 'om_turn';
    let daemon = true;
    setLarkReadRouter(createCliRelayRouter({
      mayServe: () => true,
      post: (_app, path, body) => {
        if (!daemon) return undefined;
        posted.push({ path, body: JSON.parse(body) });
        return Promise.resolve(new Response(JSON.stringify(feishuAnswer()), {
          status: 200, headers: { 'content-type': 'application/json', 'x-botmux-relay': '1' } }));
      },
      turnMessage: () => turn, consumer: () => 'cli:history', reserveMs: () => 5000,
    }));
    const { client, configs } = feishu();
    await expect(client.request({ method: 'get', url: chatList })).resolves.toEqual(feishuAnswer());
    turn = 'turn-not-a-message';
    await client.request({ method: 'get', url: chatList });
    expect(posted.map(entry => entry.body.seen)).toEqual([['om_turn'], undefined]);
    expect(posted[0]).toMatchObject({ path: '/api/lark/v1/read', body: { consumer: 'cli:history', path: '/open-apis/im/v1/messages' } });
    expect(configs).toEqual([]);
    daemon = false;
    await client.request({ method: 'get', url: chatList });
    expect(configs).toHaveLength(1);
  });
});

describe('plugins reading through the host while a server serves', () => {
  const deps = (route: HostApiDeps['route'], reportDirect = vi.fn()) => {
    const direct = vi.fn(async () => ({ kind: 'response' as const, response: { status: 200, headers: {}, body: feishuAnswer() } }));
    const value: HostApiDeps = {
      servesApp: () => true, grant: () => grant([{ scope: { chats: [chat] }, capabilities: ['lark.read'] }]),
      tokenMatches: () => true, readDirect: direct, chatOfMessage: async () => chat, ledger: () => {},
      servingPlugin: () => 'server', route, reportDirect,
    };
    return { value, direct, reportDirect };
  };
  const req = (plugin: string, headers: Record<string, string> = {}) => ({ method: 'GET',
    url: `/api/plugins/lark/v1${chatList}`, headers: { authorization: 'Bearer t', 'x-botmux-plugin': plugin, 'x-lark-app-id': appId, ...headers } }) as never;

  it('another plugin is answered by the server; the server itself and no-cache reads go to Feishu', async () => {
    const route = vi.fn(async (_request: LarkGet, _budget: unknown) => ({ kind: 'answer' as const,
      response: { status: 200, headers: { 'content-type': 'application/json' }, body: feishuAnswer([{ message_id: 'om_s', chat_id: chat }]) } }));
    const other = deps(route);
    const routed = await handlePluginLarkRead(req('other'), other.value);
    expect(routed.body).toEqual(feishuAnswer([{ message_id: 'om_s', chat_id: chat }]));
    expect(route.mock.calls[0]![0].consumer).toBe('plugin:other');
    expect(other.direct).not.toHaveBeenCalled();
    const self = deps(route);
    await handlePluginLarkRead(req('server'), self.value);
    expect(self.direct).toHaveBeenCalledTimes(1);
    const fresh = deps(route);
    await handlePluginLarkRead(req('other', { 'cache-control': 'no-cache' }), fresh.value);
    expect(fresh.direct).toHaveBeenCalledTimes(1);
    expect(fresh.reportDirect).toHaveBeenCalledWith(expect.objectContaining({ path: '/open-apis/im/v1/messages' }), expect.anything(), 'live');
    expect(route).toHaveBeenCalledTimes(1);
  });
});

describe('the example plugin', () => {
  it('answers from memory only when it has the trigger message', async () => {
    const example = createLarkReadServer({ token, appId });
    const port = await listen(example);
    router(port);
    const post = (event: object) => loopbackFetch(`http://127.0.0.1:${port}/botmux/events/v1`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(event) });
    await post({ id: 'e1', providerType: 'im.message.receive_v1', scope: { kind: 'chat', id: chat },
      data: { messageId: 'om_known', type: 'text', content: '{"text":"hi"}', createdAt: 1 } });
    const { client, configs } = feishu();
    const local = await withSeenMessages(['om_known'], () => client.request({ method: 'get', url: chatList }));
    expect(local.data.items.map((item: { message_id: string }) => item.message_id)).toEqual(['om_known']);
    expect(configs).toEqual([]);
    // Unknown trigger: it reads through the host, which is not running here,
    // and says so; the host then reads Feishu directly.
    await withSeenMessages(['om_unknown'], () => client.request({ method: 'get', url: chatList }));
    expect(configs).toHaveLength(1);
  });
});

describe('manifest', () => {
  it('accepts routes on the read list only', () => {
    expect(readLarkReadsContribution({ schemaVersion: 1, basePath: '/botmux/lark/v1', routes: ['GET /open-apis/im/v1/chats'] }))
      .toEqual({ schemaVersion: 1, basePath: '/botmux/lark/v1', routes: ['GET /open-apis/im/v1/chats'] });
    for (const bad of [
      { schemaVersion: 1, basePath: '/x', routes: ['POST /open-apis/im/v1/messages'] },
      { schemaVersion: 1, basePath: '/x/../y', routes: ['GET /open-apis/im/v1/chats'] },
      { schemaVersion: 1, basePath: '/x', routes: [] },
      { schemaVersion: 2, basePath: '/x', routes: ['GET /open-apis/im/v1/chats'] },
    ]) expect(() => readLarkReadsContribution(bad)).toThrow('invalid_plugin_lark_reads');
  });
});
