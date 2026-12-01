/**
 * CLI reads go through the daemon, so a read server answers them too.
 *
 *   POST /api/lark/v1/read   (trusted host IPC)
 *   { appId, path, search, range?, seen?, consumer? }
 *
 * The daemon performs the read with its own client, inside
 * `withSeenMessages(seen)`: its router routes it like any of its own reads.
 * The answer comes back in Feishu's shape, marked `X-Botmux-Relay: 1`. A CLI
 * that cannot reach the daemon reads Feishu directly, as before.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  isMessageId, matchLarkReadRoute, withLarkReadConsumer, withLarkReadDeadline, withSeenMessages, type LarkGet,
  type LarkReadOutcome,
  type LarkReadRouter,
} from '../../../im/lark/transport/hooks.js';

export const LARK_READ_RELAY_ROUTE = '/api/lark/v1/read';
const RELAY_HEADER = 'x-botmux-relay';
const PASSED_HEADERS = /^(content-type|content-disposition|content-length|content-range|accept-ranges|retry-after|x-ogw-ratelimit-.+)$/i;

export interface RelayRequest {
  appId: string;
  path: string;
  search: string;
  range?: string;
  seen?: string[];
  consumer?: string;
  /** What is left of the CLI's deadline for this read. */
  deadlineMs?: number;
}

export function parseRelayRequest(raw: unknown): RelayRequest | undefined {
  const value = raw as Partial<RelayRequest> | null;
  if (!value || typeof value !== 'object' || typeof value.appId !== 'string' || !value.appId
    || typeof value.path !== 'string' || !matchLarkReadRoute(value.path) || typeof value.search !== 'string'
    || value.search.length > 8192 || (value.range !== undefined && typeof value.range !== 'string')
    || (value.seen !== undefined && (!Array.isArray(value.seen) || value.seen.length > 32 || !value.seen.every(isMessageId)))
    || (value.consumer !== undefined && (typeof value.consumer !== 'string' || !/^cli:[a-z0-9_-]{1,32}$/.test(value.consumer)))
    || (value.deadlineMs !== undefined && (!Number.isSafeInteger(value.deadlineMs) || value.deadlineMs < 1))) {
    return;
  }
  return value as RelayRequest;
}

export type ClientRequest = (config: Record<string, unknown>) => Promise<{ data: unknown; headers: unknown }>;

function plainHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const source = typeof (value as { toJSON?: unknown }).toJSON === 'function'
    ? (value as { toJSON(): Record<string, unknown> }).toJSON() : value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(source)
    .filter(([key, item]) => PASSED_HEADERS.test(key) && (typeof item === 'string' || typeof item === 'number'))
    .map(([key, item]) => [key.toLowerCase(), String(item)]));
}

/** The most a CLI may ask the daemon to spend on one read. */
const MAX_RELAY_MS = 60_000;

/** Daemon side: perform a relayed read with the bot's client and write the
 * answer. The read lives within the CLI's remaining deadline and stops when
 * the CLI goes away. */
export async function serveRelayedRead(
  relay: RelayRequest, request: ClientRequest, res: ServerResponse,
): Promise<void> {
  const file = matchLarkReadRoute(relay.path)!.template.endsWith('/resources/{file_key}');
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableFinished) gone.abort(new Error('relay_reader_gone')); });
  const deadlineMs = Math.min(relay.deadlineMs ?? 15_000, MAX_RELAY_MS);
  let status = 0;
  try {
    const result = await withLarkReadDeadline(Date.now() + deadlineMs, gone.signal,
      () => withLarkReadConsumer(relay.consumer ?? 'cli:read', () => withSeenMessages(relay.seen ?? [], () => request({
        method: 'GET', url: relay.path + (relay.search ? `?${relay.search}` : ''), params: {},
        headers: relay.range ? { Range: relay.range } : {},
        responseType: file ? 'stream' : 'text',
        timeout: deadlineMs,
        signal: gone.signal,
        validateStatus: (value: number) => { status = value; return true; },
        $return_headers: true,
      }))));
    const headers: Record<string, string> = { ...plainHeaders(result.headers), [RELAY_HEADER]: '1' };
    const body = result.data as Readable | undefined;
    if (body && typeof body.pipe === 'function') {
      res.writeHead(status, headers);
      body.on('error', () => res.destroy());
      res.on('close', () => { if (!res.writableFinished) body.destroy(); });
      body.pipe(res);
      return;
    }
    delete headers['content-length'];
    res.writeHead(status, { ...headers, 'content-type': headers['content-type'] ?? 'application/json' });
    res.end(typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? null));
  } catch {
    if (gone.signal.aborted) { res.destroy(); return; }
    if (status) throw new Error('relay_response_failed');
    res.writeHead(502, { 'content-type': 'application/json', [RELAY_HEADER]: '1', 'x-botmux-upstream': 'unreachable' });
    res.end(JSON.stringify({ code: -1, msg: 'upstream_unreachable' }));
  }
}

export interface CliRelayDeps {
  /** The bot may have a read server (some plugin holds `lark.read.serve`). */
  mayServe(appId: string): boolean;
  /** POST to the daemon that serves the bot; undefined when there is none. */
  post(appId: string, path: string, body: string, signal: AbortSignal): Promise<Response> | undefined;
  /** The current turn's message, when this turn was opened by a message. */
  turnMessage(): string | undefined;
  consumer(): string;
  reserveMs(): number;
}

/** CLI side: a router that hands claimed reads to the daemon. */
export function createCliRelayRouter(deps: CliRelayDeps): LarkReadRouter {
  return {
    claims: request => deps.mayServe(request.appId),
    async serve(request: LarkGet, budget): Promise<LarkReadOutcome> {
      const turn = deps.turnMessage();
      const seen = [...new Set([...(request.seen ?? []), ...(isMessageId(turn) ? [turn] : [])])];
      const remaining = budget.deadlineAt - Date.now();
      // The daemon gets the time left minus what a direct read here needs.
      const relayMs = Math.floor(remaining - Math.min(deps.reserveMs(), remaining / 2));
      if (relayMs < 100 || budget.signal?.aborted) return { kind: 'direct', reason: 'unrouted' };
      const body: RelayRequest = {
        appId: request.appId, path: request.path, search: request.search,
        ...(request.range ? { range: request.range } : {}), ...(seen.length ? { seen } : {}), consumer: deps.consumer(),
        deadlineMs: relayMs,
      };
      // Time to a usable answer; a file then streams under the caller's own signal.
      const usable = new AbortController();
      const timer = setTimeout(() => usable.abort(new Error('relay_timeout')), relayMs);
      timer.unref?.();
      const signal = budget.signal ? AbortSignal.any([budget.signal, usable.signal]) : usable.signal;
      try {
        let response: Response | undefined;
        try {
          response = await deps.post(request.appId, LARK_READ_RELAY_ROUTE, JSON.stringify(body), signal);
        } catch {
          return { kind: 'direct', reason: 'unrouted' };
        }
        if (!response) return { kind: 'direct', reason: 'unrouted' };
        if (response.headers.get(RELAY_HEADER) !== '1' || !response.body) {
          await response.body?.cancel();
          return { kind: 'direct', reason: 'unrouted' };
        }
        if (response.status === 502 && response.headers.get('x-botmux-upstream') === 'unreachable') {
          await response.body.cancel();
          return { kind: 'upstream_failed' };
        }
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => { if (PASSED_HEADERS.test(key)) headers[key] = value; });
        if (/\bjson\b/i.test(headers['content-type'] ?? '')) {
          try {
            const raw = Buffer.from(await response.arrayBuffer());
            delete headers['content-length'];
            return { kind: 'answer', response: { status: response.status, headers, body: JSON.parse(raw.toString('utf8')), raw } };
          } catch {
            return { kind: 'direct', reason: 'unrouted' };
          }
        }
        clearTimeout(timer);
        return { kind: 'answer', response: { status: response.status, headers,
          body: Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>) } };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function readRelayBody(req: IncomingMessage, limit = 16 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('relay_body_too_large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
