/**
 * F4: the plugin that serves a bot's reads answers them in Feishu's shape.
 *
 * A read is claimed when its route is one the plugin declared (`larkReads`)
 * and exactly one plugin holds `lark.read.serve` for its chat. The router sends
 * it on at once: it never waits for the plugin to catch up on events. The
 * plugin decides from the trigger messages (`X-Botmux-Seen`) and its own
 * coverage whether to answer from what it has or read Feishu itself (F3).
 *
 * The plugin gets the read's deadline minus the time kept back for one direct
 * read. Whenever it is not there, too slow, or answers in anything but
 * Feishu's shape, the host reads Feishu directly with the time kept back, so a
 * caller sees what a direct read gives. Five such failures in a row open a
 * 30 s breaker for the bot.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { grantAllows, type PluginGrant } from '../grants.js';
import {
  isMessageId, matchLarkReadRoute, type LarkGet, type LarkReadOutcome, type LarkReadRouter, type LarkResponse,
} from '../../../im/lark/transport/hooks.js';
import { chatOfRequest, chatsInAnswer, type RawRead } from './host-api.js';
import { decodePageToken, translatePageToken } from './page-token.js';

export interface ReadServer {
  pluginId: string;
  basePath: string;
  routes: readonly string[];
  grant: PluginGrant;
  /** Granted `host.delivery.gap_v1`, so it learns of events it will never get. */
  receivesGaps: boolean;
}

export interface ReadRouterDeps {
  /** Plugins of this bot that declare `larkReads` and hold `lark.read.serve` somewhere. */
  servers(appId: string): ReadServer[];
  /** The running service of a plugin, or undefined when it is not online. */
  service(pluginId: string): { port: number; token: string } | undefined;
  /** The chat of a message, from what the host already knows. */
  locateChat(appId: string, messageId: string): string | undefined;
  /** Direct Feishu read past the router (page-token translation). */
  readDirect(request: LarkGet): Promise<RawRead>;
  /** Headers the host adds to calls to plugins (X-Botmux-Host, X-Botmux-Ingress). */
  hostHeaders(appId: string): Record<string, string>;
  /** Of a read's deadline, the time kept back for one direct read. */
  reserveMs(): number;
  /** Runs before the router claims a read; must be cheap once done (spooled exchanges). */
  beforeRoute?(appId: string): void;
  fetch(url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }): Promise<Response>;
  report(appId: string, line: string): void;
  now?(): number;
}

/** Consecutive failures that open the breaker, and for how long. */
export const BREAKER_FAILURES = 5;
export const BREAKER_OPEN_MS = 30_000;
/** Below this the plugin is not asked at all. */
const MIN_PLUGIN_MS = 100;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const PASSED_HEADERS = /^(content-type|content-disposition|content-length|content-range|accept-ranges|retry-after|x-ogw-ratelimit-.+)$/i;

type Counter =
  | 'served_local' | 'served_live' | 'served_joined' | 'served_shadow' | 'served_other'
  | 'read_server_unavailable' | 'read_server_timeout' | 'read_server_rejected'
  | 'read_server_upstream_failed' | 'read_server_host_unreachable' | 'read_server_circuit_open'
  | 'read_server_page_translated' | 'read_server_not_enabled';

export function createLarkReadRouter(deps: ReadRouterDeps): LarkReadRouter & {
  serverFor(request: LarkGet): ReadServer | undefined;
  counts(appId: string): Partial<Record<Counter, number>>;
} {
  const now = deps.now ?? Date.now;
  const breakers = new Map<string, { failures: number; openUntil: number }>();
  const counters = new Map<string, Partial<Record<Counter, number>>>();
  const lastLog = new Map<string, number>();
  const notEnabledLog = new Map<string, number>();

  const count = (appId: string, name: Counter) => {
    const entry = counters.get(appId) ?? {};
    entry[name] = (entry[name] ?? 0) + 1;
    counters.set(appId, entry);
    if (now() - (lastLog.get(appId) ?? 0) >= 60_000) {
      lastLog.set(appId, now());
      deps.report(appId, `lark_reads ${Object.entries(entry).map(([key, value]) => `${key}=${value}`).join(' ')}`);
    }
  };
  const notEnabled = (appId: string, why: string) => {
    const key = `${appId}:${why}`;
    if (now() - (notEnabledLog.get(key) ?? -Infinity) < 600_000) return;
    notEnabledLog.set(key, now());
    deps.report(appId, `read_server_not_enabled reason=${why}`);
  };

  const serverFor = (request: LarkGet): ReadServer | undefined => {
    const template = matchLarkReadRoute(request.path)?.template;
    if (!template) return;
    const declared = deps.servers(request.appId).filter(server => server.routes.includes(template));
    if (!declared.length) return;
    const message = /^\/open-apis\/im\/v1\/messages\/([^/]+)/.exec(request.path)?.[1];
    const chat = chatOfRequest(request) ?? (isMessageId(message) ? deps.locateChat(request.appId, message) : undefined);
    const user = template === 'GET /open-apis/contact/v3/users/{user_id}';
    const candidates = declared.filter(server => chat
      ? grantAllows(server.grant, 'lark.read.serve', { scope: { kind: 'chat', id: chat } })
      : user ? grantAllows(server.grant, 'lark.read.serve', { scope: { kind: 'unresolved' } })
        : server.grant.some(rule => rule.capabilities.includes('lark.read.serve')));
    if (candidates.length > 1) { notEnabled(request.appId, 'several_read_servers'); return; }
    const server = candidates[0];
    if (server && !server.receivesGaps) { notEnabled(request.appId, `no_gap_grant plugin=${server.pluginId}`); return; }
    return server;
  };

  const failed = (appId: string, name: Counter) => {
    count(appId, name);
    const breaker = breakers.get(appId) ?? { failures: 0, openUntil: 0 };
    breaker.failures++;
    if (breaker.failures >= BREAKER_FAILURES) breaker.openUntil = now() + BREAKER_OPEN_MS;
    breakers.set(appId, breaker);
  };
  const succeeded = (appId: string) => breakers.set(appId, { failures: 0, openUntil: 0 });

  /** The host's own answer when the plugin cannot give one. */
  const withoutServer = async (request: LarkGet): Promise<LarkReadOutcome> => {
    const token = decodePageToken(request.query.page_token);
    if (!token) return { kind: 'direct', reason: 'fallback' };
    count(request.appId, 'read_server_page_translated');
    const answer = await translatePageToken(request, token, async search => {
      const read = await deps.readDirect({ ...request, search });
      if (read.kind === 'response') return read.response;
      return 'unreachable';
    });
    return answer === 'unreachable' ? { kind: 'upstream_failed' } : { kind: 'answer', response: answer };
  };

  async function serve(request: LarkGet, budget: { totalMs: number; signal?: AbortSignal }): Promise<LarkReadOutcome> {
    const { appId } = request;
    const server = serverFor(request);
    if (!server) return withoutServer(request);
    const breaker = breakers.get(appId);
    if (breaker && breaker.openUntil > now()) { count(appId, 'read_server_circuit_open'); return withoutServer(request); }
    const service = deps.service(server.pluginId);
    if (!service) { count(appId, 'read_server_unavailable'); return withoutServer(request); }
    const reserve = Math.min(deps.reserveMs(), budget.totalMs / 2);
    const pluginMs = Math.floor(budget.totalMs - reserve);
    if (pluginMs < MIN_PLUGIN_MS) return withoutServer(request);
    const headers: Record<string, string> = {
      ...deps.hostHeaders(appId),
      authorization: `Bearer ${service.token}`,
      'x-lark-app-id': appId,
      'x-botmux-deadline-ms': String(pluginMs),
      'x-mirror-consumer': request.consumer ?? 'botmux:daemon',
      ...(request.seen?.length ? { 'x-botmux-seen': request.seen.join(',') } : {}),
      ...(request.range ? { range: request.range } : {}),
    };
    const timeout = AbortSignal.timeout(pluginMs);
    const signal = budget.signal ? AbortSignal.any([budget.signal, timeout]) : timeout;
    const url = `http://127.0.0.1:${service.port}${server.basePath}${request.path}${request.search ? `?${request.search}` : ''}`;
    let response: Response;
    try {
      response = await deps.fetch(url, { method: 'GET', headers, signal });
    } catch {
      if (budget.signal?.aborted) throw budget.signal.reason ?? new Error('aborted');
      failed(appId, timeout.aborted ? 'read_server_timeout' : 'read_server_unavailable');
      return withoutServer(request);
    }
    try {
      const outcome = await accept(request, server, response, signal);
      if (outcome === 'rejected') { failed(appId, 'read_server_rejected'); return withoutServer(request); }
      if (outcome === 'host_unreachable') { count(appId, 'read_server_host_unreachable'); return withoutServer(request); }
      succeeded(appId);
      if (outcome === 'upstream_failed') { count(appId, 'read_server_upstream_failed'); return { kind: 'upstream_failed' }; }
      return { kind: 'answer', response: outcome };
    } catch {
      failed(appId, timeout.aborted ? 'read_server_timeout' : 'read_server_rejected');
      return withoutServer(request);
    }
  }

  /** Feishu's shape, or why not. */
  async function accept(
    request: LarkGet, server: ReadServer, response: Response, signal: AbortSignal,
  ): Promise<LarkResponse | 'rejected' | 'upstream_failed' | 'host_unreachable'> {
    const upstream = response.headers.get('x-mirror-upstream');
    if (response.status === 502 && (upstream === 'unreachable' || upstream === 'host-unreachable')) {
      await response.body?.cancel();
      return upstream === 'unreachable' ? 'upstream_failed' : 'host_unreachable';
    }
    const served = response.headers.get('x-mirror-served');
    count(request.appId, served === 'local' || served === 'live' || served === 'joined' || served === 'shadow'
      ? `served_${served}` : 'served_other');
    if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599 || !response.body) {
      await response.body?.cancel();
      return 'rejected';
    }
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { if (PASSED_HEADERS.test(key)) headers[key.toLowerCase()] = value; });
    const json = /\bjson\b/i.test(headers['content-type'] ?? '');
    const file = matchLarkReadRoute(request.path)?.template.endsWith('/resources/{file_key}') === true;
    if (!json) {
      if (!file || (response.status !== 200 && response.status !== 206)) { await response.body.cancel(); return 'rejected'; }
      return { status: response.status, headers,
        body: Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>, { signal }) };
    }
    if (Number(headers['content-length']) > MAX_JSON_BYTES) { await response.body.cancel(); return 'rejected'; }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) { await reader.cancel(); return 'rejected'; }
      chunks.push(value);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return 'rejected'; }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { code?: unknown }).code !== 'number') return 'rejected';
    if (!chatsInAnswer(body).every(chat => grantAllows(server.grant, 'lark.read.serve', { scope: { kind: 'chat', id: chat } }))) {
      return 'rejected';
    }
    delete headers['content-length'];
    return { status: response.status, headers, body };
  }

  return {
    claims(request) {
      try { deps.beforeRoute?.(request.appId); } catch { /* the spool is reported where it is read */ }
      const server = serverFor(request);
      // A read server's page token must come back to the host even when no
      // server answers any more: the host translates it.
      return !!server || decodePageToken(request.query.page_token) !== undefined;
    },
    serve,
    serverFor,
    counts: appId => ({ ...counters.get(appId) }),
  };
}
