/**
 * F3: a plugin reads Feishu through the host.
 *
 *   GET /api/plugins/lark/v1/open-apis/…?<Feishu query>
 *   Authorization: Bearer <the plugin's service token>, X-Botmux-Plugin, X-Lark-App-Id
 *
 * Linked-document GETs additionally require host-only source parameters.
 * Only the read list (`LARK_READ_ROUTES`) or a separately authorized GET
 * for a document linked by a live message, app identity, and chats in the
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
import { readLinkedDocument } from './document-read.js';
import { grantAllows } from '../grants.js';
import { isValidPluginId } from '../ids.js';
import {
  matchLarkReadRoute, matchLinkedDocumentRoute, describeLarkRequest, isMessageId, type LarkGet, type LarkReadBudget, type LarkReadOutcome,
  type LarkResponse,
} from '../../../im/lark/transport/hooks.js';

export const PLUGIN_LARK_READ_PREFIX = '/api/plugins/lark/v1';
export const READ_REASONS = ['waiting', 'arrival', 'refresh', 'hourly', 'repair', 'shadow'] as const;
export type ReadReason = typeof READ_REASONS[number];

/** The reason a plugin gave for a read (`X-Botmux-Read-Reason`), `waiting` when none or unknown. */
export function readReason(req: Pick<IncomingMessage, 'headers'>): ReadReason {
  const raw = header(req, 'x-botmux-read-reason') ?? 'waiting';
  return (READ_REASONS as readonly string[]).includes(raw) ? raw as ReadReason : 'waiting';
}

/** Titles of the documents linked in one message: `…/message-doc-titles/{message_id}`. */
export const PLUGIN_DOC_TITLES_PREFIX = `${PLUGIN_LARK_READ_PREFIX}/message-doc-titles/`;

/** Whether a request is a plugin's Feishu read; such requests authenticate
 * with the plugin's own token, not the host secret. */
export function isPluginLarkReadRoute(method: string, pathname: string): boolean {
  return method === 'GET' && (pathname.startsWith(`${PLUGIN_LARK_READ_PREFIX}/open-apis/`)
    || pathname.startsWith(PLUGIN_DOC_TITLES_PREFIX));
}

/** A direct read's raw outcome: Feishu answered, or it could not be reached. */
export type RawRead =
  | { kind: 'response'; response: LarkResponse }
  | { kind: 'unreachable' }
  | { kind: 'throttled'; retryAfterS: number }
  /** The caller's deadline passed (in the gate's queue or before a page). */
  | { kind: 'deadline' };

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
  readDirect(request: LarkGet, options: { stream: boolean; waiting: boolean; budget: LarkReadBudget }): Promise<RawRead & { queueMs?: number }>;
  /** Required only for the host's direct linked-document reads. */
  documentSource?: {
    brand(appId: string): 'feishu' | 'lark';
    isRecalled(appId: string, chatId: string, messageId: string): boolean;
  };
  /** The chat a message is in, from what the host knows or one direct read. */
  chatOfMessage(appId: string, messageId: string, budget?: LarkReadBudget): Promise<string | undefined>;
  ledger(appId: string, line: LedgerLine): void;
  /** F4: the plugin that serves this read, if any. */
  servingPlugin?(request: LarkGet): string | undefined;
  /** F4: route a read to the serving plugin. */
  route?(request: LarkGet, budget: LarkReadBudget): Promise<LarkReadOutcome>;
  /** F4: report a read that went to Feishu directly although a server would answer it. */
  reportDirect?(request: LarkGet, response: LarkResponse, direct: 'live' | 'fallback'): Promise<void>;
  now?(): number;
}

export interface HostApiResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  /** The JSON body's bytes as Feishu (or the read server) sent them. */
  raw?: Buffer;
}

/** How long a plugin's read may take when it does not say (BotMux's Feishu request timeout). */
const DEFAULT_READ_MS = 15_000;
const MAX_READ_MS = 60_000;

const PASSED_HEADERS = /^(content-type|content-disposition|content-length|content-range|accept-ranges|retry-after|x-ogw-ratelimit-.+)$/i;

export function denied(reason: string): HostApiResult {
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
  // Only where the route itself is addressed by chat. A message-addressed
  // route's query cannot name a chat for it: the message's own chat decides.
  const match = /^\/open-apis\/im\/v1\/chats\/([^/]+)/.exec(request.path);
  if (match) return chatId(match[1]);
  if (request.path === '/open-apis/im/v1/messages' && request.query.container_id_type === 'chat') {
    return chatId(request.query.container_id);
  }
}

const allows = (grant: PluginGrant | undefined, capability: 'lark.read' | 'lark.read.serve', chat: string | undefined) =>
  grantAllows(grant, capability, { scope: chat ? { kind: 'chat', id: chat } : { kind: 'unresolved' } });

/** A successful Feishu answer: `code === 0`. */
const succeeded = (body: unknown) => (body as { code?: unknown } | undefined)?.code === 0;

/**
 * Whether a successful answer has the envelope its route needs. Callers
 * default a missing `data.items` to "no messages", so `{code: 0}` alone must
 * never pass for a read server's answer.
 */
export function envelopeComplete(template: string, body: unknown): boolean {
  if (!succeeded(body)) return true;
  const data = (body as { data?: unknown }).data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const items = (data as { items?: unknown }).items;
  switch (template) {
    case 'GET /open-apis/im/v1/messages/{message_id}':
      return Array.isArray(items) && items.length > 0;
    case 'GET /open-apis/im/v1/messages':
    case 'GET /open-apis/im/v1/messages/mget':
    case 'GET /open-apis/im/v1/chats':
      // Callers read a missing `items` as "nothing there".
      return Array.isArray(items);
    default:
      return true;
  }
}

const MESSAGE_ROUTES = new Set([
  'GET /open-apis/im/v1/messages', 'GET /open-apis/im/v1/messages/mget', 'GET /open-apis/im/v1/messages/{message_id}',
]);

/**
 * Whether `answer` to `request` may be returned under `grant`. Error answers
 * reveal nothing of a chat. A successful answer must prove its scope
 * positively: every message in it names a valid chat inside the grant (and
 * the requested chat, for a chat list); every chat of a chat list is inside
 * it; a reaction list or a file needs the message's chat, known to the host;
 * a user profile belongs to no chat and needs the rule's `unresolved` scope.
 */
export async function answerInScope(
  grant: PluginGrant | undefined, capability: 'lark.read' | 'lark.read.serve', request: LarkGet, body: unknown,
  chatOfMessage: (messageId: string) => Promise<string | undefined>,
): Promise<boolean> {
  const route = matchLarkReadRoute(request.path)?.template;
  if (!route) return false;
  if (route === 'GET /open-apis/contact/v3/users/{user_id}') return !succeeded(body) || allows(grant, capability, undefined);
  if (route === 'GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}'
    || route === 'GET /open-apis/im/v1/messages/{message_id}/reactions') {
    const message = /^\/open-apis\/im\/v1\/messages\/([^/]+)/.exec(request.path)?.[1];
    const chat = isMessageId(message) ? await chatOfMessage(message) : undefined;
    return !!chat && allows(grant, capability, chat);
  }
  const requested = chatOfRequest(request);
  if (!succeeded(body)) return true;
  const items = (body as { data?: { items?: unknown } }).data?.items;
  if (MESSAGE_ROUTES.has(route) || route === 'GET /open-apis/im/v1/chats') {
    for (const item of Array.isArray(items) ? items : []) {
      const chat = chatId((item as { chat_id?: unknown })?.chat_id);
      if (!chat || !allows(grant, capability, chat)) return false;
      if (requested && MESSAGE_ROUTES.has(route) && chat !== requested) return false;
    }
    return true;
  }
  // Chat-addressed routes (chat info, members, bots): the request named the chat.
  return !!requested && allows(grant, capability, requested);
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
  return { status: response.status, headers, body: response.body, ...(response.raw ? { raw: response.raw } : {}) };
}

const businessCode = (body: unknown): number | undefined => {
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === 'number' ? code : undefined;
};

/** The read's deadline: what the plugin asked for (bounded), or BotMux's default. */
export function readBudget(req: Pick<IncomingMessage, 'headers'>, started: number, signal?: AbortSignal): LarkReadBudget {
  const askedMs = Number(header(req, 'x-botmux-deadline-ms'));
  return {
    deadlineAt: started + (Number.isFinite(askedMs) && askedMs > 0 ? Math.min(askedMs, MAX_READ_MS) : DEFAULT_READ_MS),
    ...(signal ? { signal } : {}),
  };
}

/** The plugin and bot of a read, or why it is refused (token, origin, app, method). */
export function authenticate(
  req: Pick<IncomingMessage, 'headers' | 'method'>, deps: Pick<HostApiDeps, 'tokenMatches' | 'servesApp'>,
): { pluginId: string; appId: string } | HostApiResult {
  const pluginId = header(req, 'x-botmux-plugin');
  const token = tokenOf(req);
  if (!pluginId || !isValidPluginId(pluginId) || !token || !deps.tokenMatches(pluginId, token)) return denied('unauthenticated');
  if (header(req, 'origin') !== undefined) return denied('origin');
  const appId = header(req, 'x-lark-app-id');
  if (!appId || !deps.servesApp(appId)) return denied('app');
  if ((req.method ?? 'GET') !== 'GET') return denied('method');
  return { pluginId, appId };
}

function directResult(raw: RawRead): HostApiResult {
  switch (raw.kind) {
    case 'response': return shape(raw.response);
    case 'unreachable': return unreachable();
    case 'throttled': return { status: 429, headers: { 'content-type': 'application/json', 'x-botmux-throttled': '1',
      'retry-after': String(raw.retryAfterS) }, body: { code: -1, msg: 'read_throttled' } };
    case 'deadline': return { status: 504, headers: { 'content-type': 'application/json', 'x-botmux-deadline': 'exceeded' },
      body: { code: -1, msg: 'read_deadline_exceeded' } };
  }
}

/** Decide and perform one plugin read. Pure of HTTP: see `servePluginLarkRead`. */
export async function handlePluginLarkRead(
  req: Pick<IncomingMessage, 'headers' | 'url' | 'method'>, deps: HostApiDeps, signal?: AbortSignal,
): Promise<HostApiResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const budget = readBudget(req, started, signal);
  const caller = authenticate(req, deps);
  if ('status' in caller) return caller;
  const { pluginId, appId } = caller;
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (!url.pathname.startsWith(PLUGIN_LARK_READ_PREFIX + '/open-apis/')) return denied('route');
  const described = describeLarkRequest({ url: url.pathname.slice(PLUGIN_LARK_READ_PREFIX.length) + url.search });
  if (!described) return denied('route');
  const document = matchLinkedDocumentRoute(described.path);
  if (document && !url.searchParams.has('botmux_source_message_id')) return denied('route');
  const grant = deps.grant(appId, pluginId);
  if (!grant?.some(rule => rule.capabilities.includes('lark.read'))) return denied('grant');
  const reason = readReason(req);
  const logRead = (template: string, at: number, result: HostApiResult, lineReason: LedgerLine['reason'], queueMs: number) => {
    const code = businessCode(result.body);
    deps.ledger(appId, { at, plugin: pluginId, route: template, reason: lineReason, queueMs,
      durationMs: Math.max(0, now() - at), status: result.status, ...(code !== undefined ? { code } : {}) });
    return result;
  };
  if (document) {
    // These three GETs are direct only. Neither the caller nor any read
    // server can supply the message or Wiki evidence for its own access.
    if (req.method !== 'GET' || req.headers.range !== undefined || req.url?.split('?')[0] !== url.pathname
      || req.url.includes('#')) return denied('route');
    return await readLinkedDocument(deps, appId, pluginId, document, described.path, url.searchParams,
      async (path, query, template) => {
        const at = now();
        const raw = await deps.readDirect({
          appId, path, query, search: new URLSearchParams(query).toString(), consumer: `plugin:${pluginId}`,
        }, { stream: false, waiting: reason === 'waiting', budget });
        return logRead(template, at, directResult(raw), reason, raw.queueMs ?? 0);
      }) ?? denied('scope');
  }
  const route = matchLarkReadRoute(described.path);
  if (!route) return denied('route');
  const seen = (header(req, 'x-botmux-seen') ?? '').split(',').map(id => id.trim()).filter(isMessageId);
  const range = header(req, 'range');
  const request: LarkGet = {
    appId, path: described.path, query: described.query, search: described.search,
    ...(range ? { range } : {}), ...(seen.length ? { seen } : {}), consumer: `plugin:${pluginId}`,
  };
  const requestChat = chatOfRequest(request);
  if (requestChat && !allows(grant, 'lark.read', requestChat)) return denied('scope');
  const noCache = /\bno-cache\b/i.test(header(req, 'cache-control') ?? '');
  const serving = deps.servingPlugin?.(request);
  const stream = route.template.endsWith('/resources/{file_key}');
  const inScope = (body: unknown) => answerInScope(grant, 'lark.read', request, body,
    message => deps.chatOfMessage(appId, message, budget));
  const finish = (result: HostApiResult, lineReason: LedgerLine['reason'], queueMs: number) =>
    logRead(route.template, started, result, lineReason, queueMs);

  // Another plugin's read goes where the host's own reads go.
  // A file names no chat: find the message's chat before anything is fetched.
  if (stream && !await inScope(undefined)) return finish(denied('scope'), reason, 0);
  let routedFailed = false;
  if (deps.route && serving && serving !== pluginId && !noCache) {
    const outcome = await deps.route(request, budget);
    if (outcome.kind === 'answer') {
      if (!stream && !await inScope(outcome.response.body)) return finish(denied('scope'), 'routed', 0);
      return finish(shape(outcome.response), 'routed', 0);
    }
    if (outcome.kind === 'upstream_failed') return finish(unreachable(), 'routed', 0);
    routedFailed = outcome.reason === 'fallback';
  }
  const raw = await deps.readDirect(request, { stream, waiting: reason === 'waiting', budget });
  const queueMs = raw.queueMs ?? 0;
  if (raw.kind !== 'response') return finish(directResult(raw), reason, queueMs);
  if (!stream && !await inScope(raw.response.body)) return finish(denied('scope'), reason, queueMs);
  if (serving && serving !== pluginId && !stream && (noCache || routedFailed)) {
    await deps.reportDirect?.(request, raw.response, noCache ? 'live' : 'fallback');
  }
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
    // The reader went away: stop the source too (a read server or Feishu).
    res.on('close', () => { if (!res.writableFinished) body.destroy(); });
    body.pipe(res);
    return;
  }
  // Feishu's bytes as they came, when known.
  const text = result.raw ?? JSON.stringify(result.body ?? null);
  const headers: Record<string, string> = { ...result.headers, 'content-type': result.headers['content-type']?.includes('json')
    ? result.headers['content-type'] : 'application/json; charset=utf-8' };
  delete headers['content-length'];
  res.writeHead(result.status, headers);
  res.end(text);
}
