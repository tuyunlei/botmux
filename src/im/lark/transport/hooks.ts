/**
 * Transport hooks on each bot's Feishu SDK client.
 *
 * Every bot client gets its own wrapper around the SDK's shared axios instance
 * (`larkHttpInstanceFor`). The wrapper exposes the same `defaults` and
 * `interceptors`, so `configureLarkClientHttpTimeout`, timeouts, `Range`,
 * `responseType: 'stream'` and abort signals behave as before: in the end the
 * same axios instance sends the request.
 *
 * Two optional hooks hang on it, both registered by whoever assembles the
 * process; this file imports no plugin module:
 *
 * - Exchange listeners (`onLarkExchange`): a successful IM write, or a read a
 *   router claims that went to Feishu directly, is handed to them before the
 *   caller gets its result. A listener that declines an app (`wants`) leaves
 *   that app's requests untouched.
 * - A read router (`setLarkReadRouter`): it may answer a GET in Feishu's own
 *   shape; when it does not, the request goes to Feishu with the time left.
 *
 * Without a listener that wants the app and without a router that claims the
 * read, a request is passed to the SDK's instance unchanged.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import * as Lark from '@larksuiteoapi/node-sdk';

/** A Feishu read as the router sees it. */
export interface LarkGet {
  appId: string;
  /** `/open-apis/…`, path parameters interpolated. */
  path: string;
  /** Repeated keys are joined with `,` (Feishu IDs hold no comma). */
  query: Record<string, string>;
  /** The query as Feishu receives it, repeated keys kept. */
  search: string;
  range?: string;
  /** Messages the reader has already seen (trigger messages). */
  seen?: string[];
  /** Who read, for accounting. */
  consumer?: string;
}

/** A response in Feishu's shape. */
export interface LarkResponse {
  status: number;
  headers: Record<string, string>;
  /** Parsed JSON, or the bytes of a file. */
  body: unknown;
}

export type LarkReadOutcome =
  | { kind: 'answer'; response: LarkResponse }
  /** Read Feishu directly. `fallback`: the router tried and gave up. */
  | { kind: 'direct'; reason: 'fallback' | 'unrouted' }
  /** The answerer could not reach Feishu: the caller gets a network error. */
  | { kind: 'upstream_failed' };

export interface LarkReadRouter {
  /** Whether this read is the router's to answer. */
  claims(request: LarkGet): boolean;
  /** `totalMs` is the request's whole deadline; the router keeps time back for a direct read. */
  serve(request: LarkGet, budget: { totalMs: number; signal?: AbortSignal }): Promise<LarkReadOutcome>;
}

export type LarkWriteOperation =
  | 'send' | 'reply' | 'edit' | 'update_card' | 'recall' | 'forward' | 'merge_forward'
  | 'reaction_add' | 'reaction_remove' | 'pin' | 'unpin' | 'cardkit_update';

export interface LarkExchange {
  appId: string;
  exchangeId: string;
  /** ms, when the response arrived. */
  at: number;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query: Record<string, string>;
  requestBody?: unknown;
  status: number;
  response: unknown;
  operation?: LarkWriteOperation | 'read';
  messageId?: string;
  chatId?: string;
  /** CardKit only: the card the update was for. */
  cardId?: string;
  /** CardKit streaming: `final` once streaming ends or the card is replaced. */
  streaming?: { final: boolean };
  direct?: 'live' | 'fallback' | 'unrouted';
}

interface ReadContext { live?: true; unrouted?: true; seen?: readonly string[]; consumer?: string }
const readContext = new AsyncLocalStorage<ReadContext>();

/** Reads inside `work` go to Feishu itself, never to a router. Their answers
 * are still handed to exchange listeners. For reads whose purpose is to find
 * a change the router's answerer cannot know yet. */
export function withLiveLarkRead<T>(work: () => Promise<T>): Promise<T> {
  return readContext.run({ ...readContext.getStore(), live: true }, work);
}

/** Claimed reads inside `work` carry these message IDs as seen by the reader.
 * Nested calls take the union. */
export function withSeenMessages<T>(messageIds: readonly (string | undefined)[], work: () => Promise<T>): Promise<T> {
  const outer = readContext.getStore();
  const ids = [...new Set([...(outer?.seen ?? []), ...messageIds.filter(isMessageId)])];
  return readContext.run({ ...outer, seen: ids }, work);
}

/** Reads inside `work` are not offered to the router and not reported. For
 * reads a router makes itself, so they never come back to it. */
export function withUnroutedLarkRead<T>(work: () => Promise<T>): Promise<T> {
  return readContext.run({ ...readContext.getStore(), unrouted: true }, work);
}

/** Name the reader of claimed reads inside `work` (accounting only). */
export function withLarkReadConsumer<T>(consumer: string, work: () => Promise<T>): Promise<T> {
  return readContext.run({ ...readContext.getStore(), consumer }, work);
}

export function isMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^om_[A-Za-z0-9_-]{1,128}$/.test(value);
}

let router: LarkReadRouter | undefined;
export function setLarkReadRouter(next: LarkReadRouter | undefined): void {
  router = next;
}

type ExchangeListener = { listener: (record: LarkExchange) => void | Promise<void>; wants: (appId: string) => boolean };
const listeners = new Set<ExchangeListener>();

export function onLarkExchange(
  listener: (record: LarkExchange) => void | Promise<void>,
  wants: (appId: string) => boolean = () => true,
): () => void {
  const entry = { listener, wants };
  listeners.add(entry);
  return () => { listeners.delete(entry); };
}

function wanted(appId: string): ExchangeListener[] {
  const out: ExchangeListener[] = [];
  for (const entry of listeners) {
    try { if (entry.wants(appId)) out.push(entry); } catch { /* a failing listener never affects the call */ }
  }
  return out;
}

/** Hand a record to the listeners that want its app; never throws. */
export async function emitLarkExchange(record: LarkExchange): Promise<void> {
  await Promise.all(wanted(record.appId).map(async ({ listener }) => {
    try { await listener(record); } catch { /* the call goes on */ }
  }));
}

// ─── request description ──────────────────────────────────────────────────

/** Read-only GETs that may be answered in Feishu's shape (the §9.1 table). */
export const LARK_READ_ROUTES = [
  'GET /open-apis/im/v1/messages',
  'GET /open-apis/im/v1/messages/mget',
  'GET /open-apis/im/v1/messages/{message_id}',
  'GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}',
  'GET /open-apis/im/v1/messages/{message_id}/reactions',
  'GET /open-apis/im/v1/chats',
  'GET /open-apis/im/v1/chats/{chat_id}',
  'GET /open-apis/im/v1/chats/{chat_id}/members',
  'GET /open-apis/im/v1/chats/{chat_id}/members/is_in_chat',
  'GET /open-apis/im/v1/chats/{chat_id}/members/bots',
  'GET /open-apis/contact/v3/users/{user_id}',
] as const;

const SEGMENT = '[A-Za-z0-9_.~-]{1,256}';
function templateRegex(template: string): RegExp {
  const [, path] = template.split(' ');
  return new RegExp('^' + path!.replace(/\{[a-z_]+\}/g, `(${SEGMENT})`) + '$');
}
const ROUTE_MATCHERS = LARK_READ_ROUTES.map(template => ({ template, regex: templateRegex(template) }));

/** The route template a GET path matches, if it is on the read list. Literal
 * segments win over parameters (`messages/mget` is not a message ID). */
export function matchLarkReadRoute(path: string): { template: string; params: string[] } | undefined {
  for (const { template, regex } of ROUTE_MATCHERS) {
    const match = regex.exec(path);
    if (!match) continue;
    if (template.endsWith('/{message_id}') && match[1] === 'mget') continue;
    return { template, params: match.slice(1) };
  }
}

export interface DescribedRequest { path: string; query: Record<string, string>; search: string }

/** Path and query of an axios request config as Feishu would receive them. */
export function describeLarkRequest(config: { url?: string; params?: unknown }): DescribedRequest | undefined {
  if (typeof config.url !== 'string') return;
  let url: URL;
  try { url = new URL(config.url, 'http://relative.invalid'); } catch { return; }
  if (!url.pathname.startsWith('/open-apis/')) return;
  const search = new URLSearchParams(url.search);
  if (config.params && typeof config.params === 'object') {
    for (const [key, value] of Object.entries(config.params as Record<string, unknown>)) {
      if (value === undefined || value === null) continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && item !== null) search.append(key, String(item));
      }
    }
  }
  const query: Record<string, string> = {};
  for (const key of new Set(search.keys())) query[key] = search.getAll(key).join(',');
  return { path: url.pathname, query, search: search.toString() };
}

const WRITES: Array<{ method: string; regex: RegExp; operation: LarkWriteOperation }> = [
  ['POST', '/open-apis/im/v1/messages', 'send'],
  ['POST', '/open-apis/im/v1/messages/merge_forward', 'merge_forward'],
  ['POST', '/open-apis/im/v1/messages/{id}/reply', 'reply'],
  ['PUT', '/open-apis/im/v1/messages/{id}', 'edit'],
  ['PATCH', '/open-apis/im/v1/messages/{id}', 'update_card'],
  ['DELETE', '/open-apis/im/v1/messages/{id}', 'recall'],
  ['POST', '/open-apis/im/v1/messages/{id}/forward', 'forward'],
  ['POST', '/open-apis/im/v1/messages/{id}/reactions', 'reaction_add'],
  ['DELETE', '/open-apis/im/v1/messages/{id}/reactions/{id}', 'reaction_remove'],
  ['POST', '/open-apis/im/v1/pins', 'pin'],
  ['DELETE', '/open-apis/im/v1/pins/{id}', 'unpin'],
  ['PUT', '/open-apis/cardkit/v1/cards/{id}', 'cardkit_update'],
  ['PATCH', '/open-apis/cardkit/v1/cards/{id}/settings', 'cardkit_update'],
  ['POST', '/open-apis/cardkit/v1/cards/{id}/batch_update', 'cardkit_update'],
  ['POST', '/open-apis/cardkit/v1/cards/{id}/elements', 'cardkit_update'],
  ['PUT', '/open-apis/cardkit/v1/cards/{id}/elements/{id}', 'cardkit_update'],
  ['PATCH', '/open-apis/cardkit/v1/cards/{id}/elements/{id}', 'cardkit_update'],
  ['DELETE', '/open-apis/cardkit/v1/cards/{id}/elements/{id}', 'cardkit_update'],
  ['PUT', '/open-apis/cardkit/v1/cards/{id}/elements/{id}/content', 'cardkit_update'],
].map(([method, path, operation]) => ({
  method: method!, operation: operation as LarkWriteOperation,
  regex: new RegExp('^' + path!.replace(/\{id\}/g, `(${SEGMENT})`) + '$'),
}));

export function larkWriteOperation(method: string, path: string): { operation: LarkWriteOperation; params: string[] } | undefined {
  for (const write of WRITES) {
    if (write.method !== method) continue;
    const match = write.regex.exec(path);
    if (!match) continue;
    // `messages/merge_forward` is not a message ID.
    if (write.operation !== 'merge_forward' && match[1] === 'merge_forward') continue;
    return { operation: write.operation, params: match.slice(1) };
  }
}

const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const chatIdOf = (value: unknown): string | undefined =>
  typeof value === 'string' && /^oc_[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;

function parseBody(data: unknown): unknown {
  if (typeof data !== 'string') return data;
  try { return JSON.parse(data); } catch { return undefined; }
}

/** Card IDs this process has seen bound to a message (id_convert, card sends). */
const cardMessages = new Map<string, string>();
function rememberCard(cardId: unknown, messageId: unknown): void {
  if (typeof cardId !== 'string' || !isMessageId(messageId)) return;
  cardMessages.delete(cardId);
  cardMessages.set(cardId, messageId);
  if (cardMessages.size > 4096) cardMessages.delete(cardMessages.keys().next().value!);
}

/** Who and where an exchange concerns, from request and response. */
function locateExchange(
  operation: LarkExchange['operation'], params: string[], request: DescribedRequest, requestBody: unknown, response: unknown,
): Pick<LarkExchange, 'messageId' | 'chatId' | 'cardId' | 'streaming'> {
  const data = isRecord(response) && isRecord(response.data) ? response.data : undefined;
  const items = Array.isArray(data?.items) ? data!.items : undefined;
  const answered = data?.message_id ?? data?.message?.message_id ?? items?.[0]?.message_id;
  const answeredChat = chatIdOf(data?.chat_id) ?? chatIdOf(data?.message?.chat_id) ?? chatIdOf(items?.[0]?.chat_id);
  const receiveChat = request.query.receive_id_type === 'chat_id' ? chatIdOf(request.query.receive_id) : undefined;
  const body = isRecord(requestBody) ? requestBody : undefined;
  let messageId: unknown;
  let chatId = answeredChat;
  let cardId: string | undefined;
  let streaming: LarkExchange['streaming'];
  switch (operation) {
    case 'send': case 'reply': case 'forward': case 'merge_forward':
      messageId = answered;
      chatId ??= receiveChat;
      if (typeof body?.content === 'string' && body.msg_type === 'interactive') {
        const content = parseBody(body.content);
        if (isRecord(content) && content.type === 'card') rememberCard(content.data?.card_id, answered);
      }
      break;
    case 'pin':
      messageId = body?.message_id;
      break;
    case 'cardkit_update': {
      cardId = params[0];
      messageId = cardId ? cardMessages.get(cardId) : undefined;
      const settings = parseBody(body?.settings);
      const streamingMode = isRecord(settings) ? settings.config?.streaming_mode : undefined;
      const replaced = params.length === 1 && request.path.endsWith(`/cards/${cardId}`);
      streaming = { final: replaced || streamingMode === false };
      break;
    }
    case 'read':
      if (request.path.startsWith('/open-apis/im/v1/chats/')) chatId ??= chatIdOf(params[0]);
      else if (request.path.startsWith('/open-apis/im/v1/messages/')) messageId = params[0];
      if (request.query.container_id_type === 'chat') chatId ??= chatIdOf(request.query.container_id);
      break;
    default:
      messageId = params[0];
  }
  return {
    ...(isMessageId(messageId) ? { messageId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(cardId ? { cardId } : {}),
    ...(streaming ? { streaming } : {}),
  };
}

// ─── the wrapper ──────────────────────────────────────────────────────────

type AxiosLike = {
  request(config: any): Promise<any>;
  defaults: any;
  interceptors: any;
};

function header(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return;
  const get = (headers as { get?: (key: string) => unknown }).get;
  if (typeof get === 'function') {
    const value = get.call(headers, name);
    if (typeof value === 'string') return value;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name.toLowerCase() && typeof value === 'string') return value;
  }
}

/** A user access token (`u-…`) reads as a person, never as the app. */
function readsAsUser(config: { headers?: unknown }): boolean {
  return /^Bearer\s+u-/i.test(header(config.headers, 'authorization') ?? '');
}

const httpMethod = (config: { method?: string }) => (config.method ?? 'get').toUpperCase() as LarkExchange['method'];

function timeoutOf(config: { timeout?: number }, base: AxiosLike): number {
  const value = config.timeout || base.defaults?.timeout;
  return typeof value === 'number' && value > 0 ? value : 15_000;
}

function plainHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== 'object') return {};
  const source = typeof (headers as { toJSON?: unknown }).toJSON === 'function'
    ? (headers as { toJSON(): Record<string, unknown> }).toJSON() : headers as Record<string, unknown>;
  return Object.fromEntries(Object.entries(source)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([key, value]) => [key.toLowerCase(), String(value)]));
}

/** axios's own default `validateStatus`. */
const success = (status: number) => status >= 200 && status < 300;

function axiosError(config: any, message: string, code: string, response?: any): Error {
  return Object.assign(new Error(message), {
    name: 'AxiosError', isAxiosError: true, code, config,
    ...(response ? { response, status: response.status } : {}),
    toJSON() { return { name: 'AxiosError', message, code, status: response?.status }; },
  });
}

async function bytesOf(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body && typeof (body as Readable).pipe === 'function') {
    const chunks: Buffer[] = [];
    for await (const chunk of body as Readable) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? null));
}

/** Give a routed answer to the caller exactly as axios and the SDK's
 * interceptor would have: unwrapped on success, an AxiosError otherwise. */
async function answer(config: any, base: AxiosLike, response: LarkResponse): Promise<any> {
  const responseType = config.responseType;
  let data: unknown = response.body;
  const binary = Buffer.isBuffer(data) || data instanceof Uint8Array || typeof (data as Readable)?.pipe === 'function';
  if (responseType === 'stream') data = binary && typeof (data as Readable).pipe === 'function' ? data : Readable.from([await bytesOf(data)]);
  else if (responseType === 'arraybuffer') data = await bytesOf(data);
  else if (binary) {
    const text = (await bytesOf(data)).toString('utf8');
    try { data = JSON.parse(text); } catch { data = text; }
  }
  const headers = response.headers;
  const validate = config.validateStatus === undefined ? base.defaults?.validateStatus : config.validateStatus;
  if (validate === null || (validate ?? success)(response.status)) return config.$return_headers ? { data, headers } : data;
  throw axiosError(config, `Request failed with status code ${response.status}`,
    response.status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
    { status: response.status, statusText: '', headers, data, config });
}

/** Send to Feishu; when listeners want it, hand them the exchange first. */
async function sendDirect(
  appId: string, base: AxiosLike, config: any, method: LarkExchange['method'],
  report: { request: DescribedRequest; operation: LarkExchange['operation']; params: string[]; direct?: LarkExchange['direct']; onlySuccess: boolean } | undefined,
): Promise<any> {
  const takers = report ? wanted(appId) : [];
  if (!report || !takers.length) return base.request(config);
  let status = 0;
  let responseHeaders: Record<string, string> = {};
  const validate = config.validateStatus === undefined ? base.defaults?.validateStatus : config.validateStatus;
  const captured = {
    ...config,
    validateStatus: (value: number) => { status = value; return validate === null ? true : (validate ?? success)(value); },
  };
  const deliver = async (body: unknown) => {
    const stream = config.responseType === 'stream' || config.responseType === 'arraybuffer';
    const response = stream ? { omitted: true, bytes: Number(responseHeaders['content-length']) || 0 } : body;
    if (report.onlySuccess && !(status >= 200 && status < 300 && isRecord(body) && body.code === 0)) return;
    const requestBody = report.operation === 'read' ? undefined : parseBody(config.data);
    await emitLarkExchange({
      appId, exchangeId: randomUUID(), at: Date.now(), method, path: report.request.path, query: report.request.query,
      ...(requestBody !== undefined ? { requestBody } : {}), status, response,
      operation: report.operation,
      ...locateExchange(report.operation, report.params, report.request, requestBody, body),
      ...(report.direct ? { direct: report.direct } : {}),
    });
  };
  let result: any;
  try {
    result = await base.request({ ...captured, $return_headers: true });
  } catch (error) {
    const response = (error as { response?: { data?: unknown; headers?: unknown } }).response;
    if (response && status) {
      responseHeaders = plainHeaders(response.headers);
      await deliver(response.data);
    }
    throw error;
  }
  // `$return_headers` was added only to see the headers; give the caller what it asked for.
  const body = isRecord(result) && 'data' in result ? result.data : result;
  responseHeaders = plainHeaders(isRecord(result) ? result.headers : undefined);
  await deliver(body);
  return config.$return_headers ? result : body;
}

async function request(appId: string, base: AxiosLike, config: any): Promise<any> {
  const method = httpMethod(config);
  const described = describeLarkRequest(config);
  if (!described) return base.request(config);
  if (method === 'POST' && described.path === '/open-apis/cardkit/v1/cards/id_convert') {
    const result = await base.request(config);
    const body = config.$return_headers && isRecord(result) ? result.data : result;
    const sent = parseBody(config.data);
    if (isRecord(body) && body.code === 0 && isRecord(sent)) rememberCard(body.data?.card_id, sent.message_id);
    return result;
  }
  if (method !== 'GET') {
    const write = larkWriteOperation(method, described.path);
    if (!write) return base.request(config);
    return sendDirect(appId, base, config, method, { request: described, operation: write.operation, params: write.params, onlySuccess: true });
  }
  const route = matchLarkReadRoute(described.path);
  const context = readContext.getStore();
  const current = router;
  if (!route || !current || context?.unrouted || readsAsUser(config)) return base.request(config);
  const read: LarkGet = {
    appId, path: described.path, query: described.query, search: described.search,
    ...(header(config.headers, 'range') ? { range: header(config.headers, 'range') } : {}),
    ...(context?.seen?.length ? { seen: [...context.seen] } : {}),
    ...(context?.consumer ? { consumer: context.consumer } : {}),
  };
  let claimed = false;
  try { claimed = current.claims(read); } catch { claimed = false; }
  if (!claimed) return base.request(config);
  const report = (direct: LarkExchange['direct']) =>
    ({ request: described, operation: 'read' as const, params: route.params, direct, onlySuccess: false });
  if (context?.live) return sendDirect(appId, base, config, method, report('live'));
  const totalMs = timeoutOf(config, base);
  const started = Date.now();
  let outcome: LarkReadOutcome;
  try {
    outcome = await current.serve(read, { totalMs, ...(config.signal ? { signal: config.signal } : {}) });
  } catch {
    outcome = { kind: 'direct', reason: 'fallback' };
  }
  if (outcome.kind === 'answer') return answer(config, base, outcome.response);
  if (outcome.kind === 'upstream_failed') throw axiosError(config, 'Network Error', 'ERR_NETWORK');
  const remaining = Math.max(1, totalMs - (Date.now() - started));
  return sendDirect(appId, base, { ...config, timeout: remaining }, method,
    outcome.reason === 'fallback' ? report('fallback') : undefined);
}

const wrappers = new Map<string, unknown>();

/** Build a per-client wrapper around an axios-shaped instance. Exported for tests. */
export function wrapLarkHttpInstance(appId: string, base: AxiosLike): AxiosLike & Record<string, unknown> {
  const call = (config: any) => request(appId, base, config);
  const withBody = (method: string) => (url: string, data?: unknown, config: any = {}) => call({ ...config, url, method, data });
  const withoutBody = (method: string) => (url: string, config: any = {}) => call({ ...config, url, method });
  return {
    get defaults() { return base.defaults; },
    get interceptors() { return base.interceptors; },
    request: call,
    get: withoutBody('get'), delete: withoutBody('delete'), head: withoutBody('head'), options: withoutBody('options'),
    post: withBody('post'), put: withBody('put'), patch: withBody('patch'),
  };
}

/**
 * The http instance for one bot's SDK client. Undefined when the SDK no longer
 * exports its shared instance; the client then keeps the SDK default.
 */
export function larkHttpInstanceFor(appId: string): any {
  let base: AxiosLike | undefined;
  // Namespace access: a mocked SDK without this export throws or yields undefined.
  try { base = (Lark as unknown as { defaultHttpInstance?: AxiosLike }).defaultHttpInstance; } catch { base = undefined; }
  if (!base || typeof base.request !== 'function') return undefined;
  let wrapper = wrappers.get(appId);
  if (!wrapper) wrappers.set(appId, wrapper = wrapLarkHttpInstance(appId, base));
  return wrapper;
}
