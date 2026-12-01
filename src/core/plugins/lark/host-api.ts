/**
 * F3: a plugin reads Feishu through the host.
 *
 *   GET /api/plugins/lark/v1/open-apis/…?<Feishu query>
 *   Authorization: Bearer <the plugin's service token>, X-Botmux-Plugin, X-Lark-App-Id
 *
 * Path, query and answer are Feishu's own: a reader only changes its base URL.
 * Only the read list (`LARK_READ_ROUTES`), app identity, and chats in the
 * plugin's `lark.read` scope; a read by message ID is checked against the chat
 * in the answer and an out-of-scope answer is not returned.
 *
 * The plugin that serves this bot's reads (F4) always reads Feishu directly;
 * other plugins are routed to it like any claimed read unless they send
 * `Cache-Control: no-cache`. A direct read uses the bot's client without the
 * read router, passes the host's rate gate, and is one line in the call
 * ledger. Background reads (any `X-Botmux-Read-Reason` but `waiting`) are not
 * queued behind the gate: they get 429 and come back later.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import type { PluginGrant } from '../grants.js';
import { grantAllows } from '../grants.js';
import { isValidPluginId } from '../ids.js';
import {
  matchLarkReadRoute, describeLarkRequest, isMessageId, type LarkGet, type LarkReadOutcome, type LarkResponse,
} from '../../../im/lark/transport/hooks.js';

export const PLUGIN_LARK_READ_PREFIX = '/api/plugins/lark/v1';
export const READ_REASONS = ['waiting', 'arrival', 'refresh', 'hourly', 'repair', 'shadow'] as const;
export type ReadReason = typeof READ_REASONS[number];

/** Whether a request is a plugin's Feishu read; such requests authenticate
 * with the plugin's own token, not the host secret. */
export function isPluginLarkReadRoute(method: string, pathname: string): boolean {
  return method === 'GET' && pathname.startsWith(`${PLUGIN_LARK_READ_PREFIX}/open-apis/`);
}

/** A direct read's raw outcome: Feishu answered, or it could not be reached. */
export type RawRead =
  | { kind: 'response'; response: LarkResponse }
  | { kind: 'unreachable' }
  | { kind: 'throttled'; retryAfterS: number };

export interface LedgerLine {
  at: number; plugin: string; route: string; reason: ReadReason | 'routed'; queueMs: number; durationMs: number;
  status: number; code?: number;
}

export interface HostApiDeps {
  /** This daemon serves the bot. */
  servesApp(appId: string): boolean;
  grant(appId: string, pluginId: string): PluginGrant | undefined;
  /** Constant-time check of the plugin's service token. */
  tokenMatches(pluginId: string, token: string): boolean;
  /** Read Feishu directly, past the router, through the rate gate. */
  readDirect(request: LarkGet, options: { stream: boolean; waiting: boolean }): Promise<RawRead & { queueMs?: number }>;
  /** The chat a message is in, from what the host knows or one direct read. */
  chatOfMessage(appId: string, messageId: string): Promise<string | undefined>;
  ledger(appId: string, line: LedgerLine): void;
  /** F4: the plugin that serves this read, if any. */
  servingPlugin?(request: LarkGet): string | undefined;
  /** F4: route a read to the serving plugin. */
  route?(request: LarkGet): Promise<LarkReadOutcome>;
  /** F4: report a read that went to Feishu directly although a server would answer it. */
  reportLive?(request: LarkGet, response: LarkResponse): Promise<void>;
  now?(): number;
}

export interface HostApiResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const PASSED_HEADERS = /^(content-type|content-disposition|content-length|content-range|accept-ranges|retry-after|x-ogw-ratelimit-.+)$/i;

function denied(reason: string): HostApiResult {
  return {
    status: 403, headers: { 'content-type': 'application/json', 'x-botmux-denied': reason },
    body: { code: -1, msg: `read_denied:${reason}` },
  };
}

function header(req: Pick<IncomingMessage, 'headers'>, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

const chatId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^oc_[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;

/** Every chat a Feishu JSON answer names. */
export function chatsInAnswer(body: unknown): string[] {
  const data = (body as { data?: any } | undefined)?.data;
  if (!data || typeof data !== 'object') return [];
  const found = new Set<string>();
  const add = (value: unknown) => { const id = chatId(value); if (id) found.add(id); };
  add(data.chat_id);
  add(data.message?.chat_id);
  for (const item of Array.isArray(data.items) ? data.items : []) add(item?.chat_id);
  return [...found];
}

/** The chat a read names in its request, if any. */
export function chatOfRequest(request: Pick<LarkGet, 'path' | 'query'>): string | undefined {
  const match = /^\/open-apis\/im\/v1\/chats\/([^/]+)/.exec(request.path);
  if (match) return chatId(match[1]);
  if (request.query.container_id_type === 'chat') return chatId(request.query.container_id);
}

const allows = (grant: PluginGrant | undefined, capability: 'lark.read' | 'lark.read.serve', chat: string | undefined) =>
  grantAllows(grant, capability, { scope: chat ? { kind: 'chat', id: chat } : { kind: 'unresolved' } });

/**
 * Whether `answer` to `request` may be returned under `grant`. Reads that name
 * a chat were checked before; here every chat in the answer must be in scope.
 * A user profile names no chat and needs the rule's `unresolved` scope.
 */
export async function answerInScope(
  grant: PluginGrant | undefined, capability: 'lark.read' | 'lark.read.serve', request: LarkGet, body: unknown,
  chatOfMessage: (messageId: string) => Promise<string | undefined>,
): Promise<boolean> {
  const route = matchLarkReadRoute(request.path)?.template;
  if (route === 'GET /open-apis/contact/v3/users/{user_id}') return allows(grant, capability, undefined);
  if (route === 'GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}'
    || route === 'GET /open-apis/im/v1/messages/{message_id}/reactions') {
    const message = /^\/open-apis\/im\/v1\/messages\/([^/]+)/.exec(request.path)?.[1];
    const chat = isMessageId(message) ? await chatOfMessage(message) : undefined;
    return !!chat && allows(grant, capability, chat);
  }
  return chatsInAnswer(body).every(chat => allows(grant, capability, chat));
}

function tokenOf(req: Pick<IncomingMessage, 'headers'>): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(header(req, 'authorization') ?? '')?.[1];
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}

function shape(response: LarkResponse): HostApiResult {
  const headers = Object.fromEntries(Object.entries(response.headers)
    .filter(([key]) => PASSED_HEADERS.test(key)).map(([key, value]) => [key.toLowerCase(), value]));
  return { status: response.status, headers, body: response.body };
}

const businessCode = (body: unknown): number | undefined => {
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === 'number' ? code : undefined;
};

/** Decide and perform one plugin read. Pure of HTTP: see `servePluginLarkRead`. */
export async function handlePluginLarkRead(
  req: Pick<IncomingMessage, 'headers' | 'url' | 'method'>, deps: HostApiDeps,
): Promise<HostApiResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const pluginId = header(req, 'x-botmux-plugin');
  const token = tokenOf(req);
  if (!pluginId || !isValidPluginId(pluginId) || !token || !deps.tokenMatches(pluginId, token)) return denied('unauthenticated');
  if (header(req, 'origin') !== undefined) return denied('origin');
  const appId = header(req, 'x-lark-app-id');
  if (!appId || !deps.servesApp(appId)) return denied('app');
  if ((req.method ?? 'GET') !== 'GET') return denied('method');
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const described = describeLarkRequest({ url: url.pathname.slice(PLUGIN_LARK_READ_PREFIX.length) + url.search });
  const route = described && matchLarkReadRoute(described.path);
  if (!described || !route) return denied('route');
  const grant = deps.grant(appId, pluginId);
  if (!grant?.some(rule => rule.capabilities.includes('lark.read'))) return denied('grant');
  const seen = (header(req, 'x-botmux-seen') ?? '').split(',').map(id => id.trim()).filter(isMessageId);
  const range = header(req, 'range');
  const request: LarkGet = {
    appId, path: described.path, query: described.query, search: described.search,
    ...(range ? { range } : {}), ...(seen.length ? { seen } : {}), consumer: `plugin:${pluginId}`,
  };
  const requestChat = chatOfRequest(request);
  if (requestChat && !allows(grant, 'lark.read', requestChat)) return denied('scope');
  const rawReason = header(req, 'x-botmux-read-reason') ?? 'waiting';
  const reason: ReadReason = (READ_REASONS as readonly string[]).includes(rawReason) ? rawReason as ReadReason : 'waiting';
  const noCache = /\bno-cache\b/i.test(header(req, 'cache-control') ?? '');
  const serving = deps.servingPlugin?.(request);
  const stream = route.template.endsWith('/resources/{file_key}');
  const inScope = (body: unknown) => answerInScope(grant, 'lark.read', request, body,
    message => deps.chatOfMessage(appId, message));
  const finish = (result: HostApiResult, lineReason: LedgerLine['reason'], queueMs: number) => {
    const code = businessCode(result.body);
    deps.ledger(appId, { at: started, plugin: pluginId, route: route.template, reason: lineReason, queueMs,
      durationMs: Math.max(0, now() - started), status: result.status, ...(code !== undefined ? { code } : {}) });
    return result;
  };

  // Another plugin's read goes where the host's own reads go.
  if (deps.route && serving && serving !== pluginId && !noCache) {
    const outcome = await deps.route(request);
    if (outcome.kind === 'answer') {
      if (!await inScope(outcome.response.body)) return finish(denied('scope'), 'routed', 0);
      return finish(shape(outcome.response), 'routed', 0);
    }
    if (outcome.kind === 'upstream_failed') return finish(unreachable(), 'routed', 0);
  }
  // A file names no chat: find the message's chat before fetching any bytes.
  if (stream && !await inScope(undefined)) return finish(denied('scope'), reason, 0);
  const raw = await deps.readDirect(request, { stream, waiting: reason === 'waiting' });
  const queueMs = raw.queueMs ?? 0;
  if (raw.kind === 'throttled') {
    return finish({ status: 429, headers: { 'content-type': 'application/json', 'x-botmux-throttled': '1',
      'retry-after': String(raw.retryAfterS) }, body: { code: -1, msg: 'read_throttled' } }, reason, queueMs);
  }
  if (raw.kind === 'unreachable') return finish(unreachable(), reason, queueMs);
  if (!stream && !await inScope(raw.response.body)) return finish(denied('scope'), reason, queueMs);
  if (noCache && serving && serving !== pluginId && !stream) await deps.reportLive?.(request, raw.response);
  return finish(shape(raw.response), reason, queueMs);
}

function unreachable(): HostApiResult {
  return { status: 502, headers: { 'content-type': 'application/json', 'x-botmux-upstream': 'unreachable' },
    body: { code: -1, msg: 'upstream_unreachable' } };
}

/** Write a result to the HTTP response: JSON, or a file stream as it came. */
export function writeHostApiResult(res: ServerResponse, result: HostApiResult): void {
  const body = result.body as Readable | undefined;
  if (body && typeof body.pipe === 'function') {
    res.writeHead(result.status, result.headers);
    body.on('error', () => res.destroy());
    body.pipe(res);
    return;
  }
  const text = JSON.stringify(result.body ?? null);
  const headers: Record<string, string> = { ...result.headers, 'content-type': result.headers['content-type']?.includes('json')
    ? result.headers['content-type'] : 'application/json; charset=utf-8' };
  delete headers['content-length'];
  res.writeHead(result.status, headers);
  res.end(text);
}
