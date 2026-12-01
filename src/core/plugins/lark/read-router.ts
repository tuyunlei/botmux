/**
 * F4: the plugin that serves a bot's reads answers them in Feishu's shape.
 *
 * A read is claimed when its route is one the plugin declared (`larkReads`)
 * and exactly one plugin holds `lark.read.serve` and the delivery-gap grant
 * for every chat the read concerns. The chat is resolved before anything is
 * sent: a read whose chat the host does not know goes only to a plugin
 * granted every chat. The router sends the read on at once; it never waits
 * for the plugin to catch up on events.
 *
 * One deadline covers the whole read. The plugin gets it minus the time kept
 * back for one direct read, to produce a usable answer (status and headers;
 * the whole body for JSON). A file then streams under the caller's own
 * cancellation: closing the stream cancels the transfer. Whenever the plugin
 * is not there, too slow, or answers in anything but Feishu's shape, the
 * transport reads Feishu directly with the time kept back.
 *
 * Breaker: five failures in a row (no service, no connection, timeout, a
 * dropped answer) open it for 30 s; then one read probes. A late success from
 * before the breaker opened does not close it. A caller that gave up is
 * neither a failure nor a fallback.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { grantAllows, type PluginGrant } from '../grants.js';
import {
  isMessageId, matchLarkReadRoute, type LarkGet, type LarkReadBudget, type LarkReadOutcome, type LarkReadRouter,
  type LarkResponse,
} from '../../../im/lark/transport/hooks.js';
import { answerInScope, chatOfRequest, envelopeComplete } from './host-api.js';

/** Where a read lands: chats, no chat at all (a user), or chats the host cannot name. */
export type ReadTarget = { kind: 'chats'; ids: string[] } | { kind: 'unresolved' } | { kind: 'unknown' };

export interface ReadServer {
  pluginId: string;
  basePath: string;
  routes: readonly string[];
  grant: PluginGrant;
  /** Whether the plugin receives delivery gaps for this target (`unknown`: for every chat). */
  receivesGaps(target: ReadTarget): boolean;
}

export interface ReadRouterDeps {
  /** Plugins of this bot that declare `larkReads` and hold `lark.read.serve` somewhere. */
  servers(appId: string): ReadServer[];
  /** The running service of a plugin, or undefined when it is not online. */
  service(pluginId: string): { port: number; token: string } | undefined;
  /** The chat of a message, from what the host already knows. */
  locateChat(appId: string, messageId: string): string | undefined;
  /** Headers the host adds to calls to plugins (X-Botmux-Host, X-Botmux-Ingress). */
  hostHeaders(appId: string): Record<string, string>;
  /** Of a read's remaining time, the time kept back for one direct read (at most half). */
  reserveMs(): number;
  /** Runs before a read is given to a server (appends spooled exchanges).
   * Only reached when a server would answer: an ungranted bot never gets here. */
  beforeRoute?(appId: string): void;
  /** Whether the server's copy of `target` may be incomplete right now: the
   * host could not record everything yet (spool), or the plugin has not taken
   * a gap of that scope. Such reads are not given to the server. */
  suspended?(appId: string, pluginId: string, target: ReadTarget): boolean;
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
  | 'read_server_cancelled' | 'read_server_suspended';

/** Every grant rule that covers all chats for `capability`. */
export function coversAllChats(grant: PluginGrant, capability: string, type?: string): boolean {
  return grant.some(rule => rule.capabilities.includes(capability as never) && rule.scope.chats === 'all'
    && !rule.scope.exceptChats?.length && (type === undefined || rule.events.includes(type)));
}

/** Whether a plugin receives delivery gaps wherever it would serve `target`. */
export function gapReceiver(grant: PluginGrant, declaresGaps: boolean, gapType: string): (target: ReadTarget) => boolean {
  return target => declaresGaps && (target.kind === 'unknown'
    ? coversAllChats(grant, 'observe', gapType)
    : target.kind === 'unresolved'
      ? grantAllows(grant, 'observe', { type: gapType, scope: { kind: 'unresolved' } })
      : target.ids.every(id => grantAllows(grant, 'observe', { type: gapType, scope: { kind: 'chat', id } })));
}

interface Breaker { failures: number; openUntil: number; generation: number; probing: boolean }

export function createLarkReadRouter(deps: ReadRouterDeps): LarkReadRouter & {
  serverFor(request: LarkGet): ReadServer | undefined;
  counts(appId: string): Partial<Record<Counter, number>>;
} {
  const now = deps.now ?? Date.now;
  const breakers = new Map<string, Breaker>();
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

  /** The chats a read concerns, resolved before anything is sent. */
  const targetOf = (request: LarkGet, template: string): ReadTarget => {
    if (template === 'GET /open-apis/contact/v3/users/{user_id}') return { kind: 'unresolved' };
    const named = chatOfRequest(request);
    if (named) return { kind: 'chats', ids: [named] };
    const message = /^\/open-apis\/im\/v1\/messages\/([^/]+)/.exec(request.path)?.[1];
    const messages = template === 'GET /open-apis/im/v1/messages/mget'
      ? (request.query.message_ids ?? '').split(',').filter(Boolean)
      : isMessageId(message) ? [message] : [];
    if (!messages.length) return { kind: 'unknown' };
    const chats = new Set<string>();
    for (const id of messages) {
      const chat = isMessageId(id) ? deps.locateChat(request.appId, id) : undefined;
      if (!chat) return { kind: 'unknown' };
      chats.add(chat);
    }
    return { kind: 'chats', ids: [...chats] };
  };

  const serves = (server: ReadServer, target: ReadTarget) => {
    if (target.kind === 'unknown') return coversAllChats(server.grant, 'lark.read.serve');
    if (target.kind === 'unresolved') return grantAllows(server.grant, 'lark.read.serve', { scope: { kind: 'unresolved' } });
    return target.ids.every(id => grantAllows(server.grant, 'lark.read.serve', { scope: { kind: 'chat', id } }));
  };

  const serverFor = (request: LarkGet): ReadServer | undefined => {
    const template = matchLarkReadRoute(request.path)?.template;
    if (!template) return;
    const declared = deps.servers(request.appId).filter(server => server.routes.includes(template));
    if (!declared.length) return;
    const target = targetOf(request, template);
    const candidates = declared.filter(server => serves(server, target));
    if (candidates.length > 1) { notEnabled(request.appId, 'several_read_servers'); return; }
    const server = candidates[0];
    if (!server) return;
    if (!server.receivesGaps(target)) { notEnabled(request.appId, `no_gap_grant plugin=${server.pluginId}`); return; }
    try { deps.beforeRoute?.(request.appId); } catch { /* the spool is reported where it is read */ }
    if (deps.suspended?.(request.appId, server.pluginId, target)) {
      count(request.appId, 'read_server_suspended');
      return;
    }
    return server;
  };

  const breakerOf = (appId: string) => {
    let breaker = breakers.get(appId);
    if (!breaker) breakers.set(appId, breaker = { failures: 0, openUntil: 0, generation: 0, probing: false });
    return breaker;
  };
  const open = (breaker: Breaker) => {
    breaker.openUntil = now() + BREAKER_OPEN_MS;
    breaker.generation++;
    breaker.failures = 0;
    breaker.probing = false;
  };
  /** Settle one attempt that started in `generation`; `probe` holds the half-open slot. */
  const settle = (appId: string, generation: number, probe: boolean, ok: boolean, name?: Counter) => {
    if (name) count(appId, name);
    const breaker = breakerOf(appId);
    if (generation !== breaker.generation) return;
    if (ok) {
      breaker.failures = 0;
      if (probe) { breaker.openUntil = 0; breaker.probing = false; }
      return;
    }
    if (probe) { open(breaker); return; }
    if (++breaker.failures >= BREAKER_FAILURES) open(breaker);
  };

  async function serve(request: LarkGet, budget: LarkReadBudget): Promise<LarkReadOutcome> {
    const { appId } = request;
    const fallback: LarkReadOutcome = { kind: 'direct', reason: 'fallback' };
    if (budget.signal?.aborted) return { kind: 'direct', reason: 'unrouted' };
    const server = serverFor(request);
    if (!server) return fallback;
    const breaker = breakerOf(appId);
    let probe = false;
    if (breaker.openUntil) {
      if (breaker.openUntil > now() || breaker.probing) { count(appId, 'read_server_circuit_open'); return fallback; }
      breaker.probing = probe = true;
    }
    const generation = breaker.generation;
    const service = deps.service(server.pluginId);
    if (!service) { settle(appId, generation, probe, false, 'read_server_unavailable'); return fallback; }
    // Deadlines are wall-clock times; `now` drives only the breaker.
    const remaining = budget.deadlineAt - Date.now();
    const pluginMs = Math.floor(remaining - Math.min(deps.reserveMs(), remaining / 2));
    if (pluginMs < MIN_PLUGIN_MS) {
      if (probe) breaker.probing = false;
      return fallback;
    }
    const headers: Record<string, string> = {
      ...deps.hostHeaders(appId),
      authorization: `Bearer ${service.token}`,
      'x-lark-app-id': appId,
      'x-botmux-deadline-ms': String(pluginMs),
      'x-mirror-consumer': request.consumer ?? 'botmux:daemon',
      ...(request.seen?.length ? { 'x-botmux-seen': request.seen.join(',') } : {}),
      ...(request.range ? { range: request.range } : {}),
    };
    // Time to a usable answer; the caller's own signal covers the transfer.
    const usable = new AbortController();
    const timer = setTimeout(() => usable.abort(new Error('read_server_timeout')), Math.min(pluginMs, 2 ** 31 - 1));
    timer.unref?.();
    const signal = budget.signal ? AbortSignal.any([budget.signal, usable.signal]) : usable.signal;
    const url = `http://127.0.0.1:${service.port}${server.basePath}${request.path}${request.search ? `?${request.search}` : ''}`;
    const failed = (name: Counter): LarkReadOutcome => {
      if (budget.signal?.aborted) { count(appId, 'read_server_cancelled'); if (probe) breaker.probing = false; return { kind: 'direct', reason: 'unrouted' }; }
      settle(appId, generation, probe, false, usable.signal.aborted ? 'read_server_timeout' : name);
      return fallback;
    };
    try {
      let response: Response;
      try {
        response = await deps.fetch(url, { method: 'GET', headers, signal });
      } catch {
        return failed('read_server_unavailable');
      }
      let outcome: Awaited<ReturnType<typeof accept>>;
      try {
        outcome = await accept(request, server, response, () => clearTimeout(timer));
      } catch {
        return failed('read_server_rejected');
      }
      if (outcome === 'rejected') return failed('read_server_rejected');
      if (outcome === 'host_unreachable') {
        if (probe) breaker.probing = false;
        count(appId, 'read_server_host_unreachable');
        return fallback;
      }
      settle(appId, generation, probe, true);
      if (outcome === 'upstream_failed') { count(appId, 'read_server_upstream_failed'); return { kind: 'upstream_failed' }; }
      return { kind: 'answer', response: outcome };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Feishu's shape, or why not. `usable` is called once the answer can be handed on. */
  async function accept(
    request: LarkGet, server: ReadServer, response: Response, usable: () => void,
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
    const template = matchLarkReadRoute(request.path)!.template;
    const json = /\bjson\b/i.test(headers['content-type'] ?? '');
    const file = template.endsWith('/resources/{file_key}');
    if (!json) {
      if (!file || (response.status !== 200 && response.status !== 206)) { await response.body.cancel(); return 'rejected'; }
      // The chat was resolved and checked before the read was sent.
      usable();
      const body = Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>);
      return { status: response.status, headers, body };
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
    usable();
    const raw = Buffer.concat(chunks);
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return 'rejected'; }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { code?: unknown }).code !== 'number'
      || !envelopeComplete(template, body)) return 'rejected';
    const inScope = await answerInScope(server.grant, 'lark.read.serve', request, body,
      async message => deps.locateChat(request.appId, message));
    if (!inScope) return 'rejected';
    delete headers['content-length'];
    return { status: response.status, headers, body, raw };
  }

  return {
    claims(request) {
      return !!serverFor(request);
    },
    serve,
    serverFor,
    counts: appId => ({ ...counters.get(appId) }),
  };
}
