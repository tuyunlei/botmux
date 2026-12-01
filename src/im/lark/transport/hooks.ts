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
import { pageTokenBinding, translatePageToken } from './page-token.js';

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
  /** Parsed JSON, or a stream of a file's bytes. */
  body: unknown;
  /** The JSON body's bytes as they came, when known. */
  raw?: Buffer;
}

/** One deadline for a read, shared by every phase: router, read server, direct read. */
export interface LarkReadBudget {
  /** Epoch ms by which the caller needs the answer. */
  deadlineAt: number;
  /** The caller gave up (its own signal, or an enclosing deadline's). */
  signal?: AbortSignal;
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
  /** The router keeps part of the budget back for a direct read. */
  serve(request: LarkGet, budget: LarkReadBudget): Promise<LarkReadOutcome>;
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

interface ReadContext {
  live?: true; unrouted?: true; seen?: readonly string[]; consumer?: string;
  deadline?: { at: number; signal?: AbortSignal };
}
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

/**
 * Claimed reads inside `work` must be answered by `deadlineAt` and stop when
 * `signal` aborts, whatever their own timeout says: the read server gets only
 * part of that time, so a direct read still fits. Nested calls keep the
 * earlier deadline.
 */
export function withLarkReadDeadline<T>(deadlineAt: number, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  const outer = readContext.getStore();
  const at = Math.min(deadlineAt, outer?.deadline?.at ?? Infinity);
  const signals = [outer?.deadline?.signal, signal].filter((item): item is AbortSignal => !!item);
  const combined = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  return readContext.run({ ...outer, deadline: { at, ...(combined ? { signal: combined } : {}) } }, work);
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

/** Which message a CardKit card is. Learned from id_convert and card sends;
 * the daemon installs a durable store so a restart does not forget them. */
export interface LarkCardStore {
  remember(appId: string, cardId: string, messageId: string): void;
  messageOf(appId: string, cardId: string): string | undefined;
}
const memoryCards = new Map<string, string>();
let cardStore: LarkCardStore = {
  remember(appId, cardId, messageId) {
    const key = `${appId}\u0000${cardId}`;
    memoryCards.delete(key);
    memoryCards.set(key, messageId);
    if (memoryCards.size > 4096) memoryCards.delete(memoryCards.keys().next().value!);
  },
  messageOf: (appId, cardId) => memoryCards.get(`${appId}\u0000${cardId}`),
};
export function setLarkCardStore(store: LarkCardStore): void { cardStore = store; }
function rememberCard(appId: string, cardId: unknown, messageId: unknown): void {
  if (typeof cardId !== 'string' || !cardId || !isMessageId(messageId)) return;
  try { cardStore.remember(appId, cardId, messageId); } catch { /* the exchange goes on without it */ }
}
function cardMessage(appId: string, cardId: string): string | undefined {
  try { return cardStore.messageOf(appId, cardId); } catch { return undefined; }
}

/** Who and where an exchange concerns, from request and response. */
function locateExchange(
  appId: string, operation: LarkExchange['operation'], params: string[], request: DescribedRequest, requestBody: unknown, response: unknown,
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
        if (isRecord(content) && content.type === 'card') rememberCard(appId, content.data?.card_id, answered);
      }
      break;
    case 'pin':
      messageId = body?.message_id;
      break;
    case 'cardkit_update': {
      cardId = params[0];
      messageId = cardId ? cardMessage(appId, cardId) : undefined;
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

const isStream = (value: unknown): value is Readable =>
  !!value && typeof (value as Readable).pipe === 'function' && typeof (value as Readable).on === 'function';

async function bytesOf(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

type AxiosErrorConstructor = new (message: string, code: string, config: unknown, request: unknown, response?: unknown) => Error;
let AxiosErrorClass: AxiosErrorConstructor | undefined;
/** axios's own AxiosError class, learned once from axios itself: a request
 * cancelled before it starts rejects with CanceledError, its subclass. */
async function axiosErrorClass(base: AxiosLike): Promise<AxiosErrorConstructor | undefined> {
  if (AxiosErrorClass) return AxiosErrorClass;
  try {
    await base.request({ url: 'http://probe.invalid/', method: 'get', signal: AbortSignal.abort(),
      adapter: async () => { throw new Error('unreachable'); } });
  } catch (error) {
    const canceled = (error as { constructor?: { prototype?: object } })?.constructor;
    const parent = canceled?.prototype ? Object.getPrototypeOf(canceled.prototype)?.constructor : undefined;
    if (typeof parent === 'function' && parent !== Error && parent !== Object) AxiosErrorClass = parent as AxiosErrorConstructor;
  }
  return AxiosErrorClass;
}

function plainAxiosError(message: string, code: string, config: unknown, response?: { status: number }): Error {
  return Object.assign(new Error(message), { name: 'AxiosError', isAxiosError: true, code, config,
    ...(response ? { response, status: response.status } : {}) });
}

/**
 * An answer that did not come from axios's own adapter, as that adapter would
 * have produced it: the wire bytes (axios's transforms parse them), the
 * request's own AxiosHeaders class, the stream itself for streams, and
 * axios's `settle` (a real AxiosError for a status `validateStatus` refuses).
 * axios then runs its transforms and every response interceptor exactly as
 * for a direct read.
 */
async function axiosResponse(base: AxiosLike, config: any, response: LarkResponse): Promise<any> {
  const Headers = config.headers?.constructor as unknown as { from?: (value: object) => unknown } | undefined;
  const headers = typeof Headers?.from === 'function' ? Headers.from({ ...response.headers }) : { ...response.headers };
  let data: unknown;
  if (isStream(response.body)) {
    data = config.responseType === 'stream' ? response.body : await bytesOf(response.body);
    if (!(config.responseType === 'stream' || config.responseType === 'arraybuffer')) data = (data as Buffer).toString('utf8');
  } else {
    const raw = response.raw ?? Buffer.from(JSON.stringify(response.body ?? null));
    data = config.responseType === 'stream' ? Readable.from([raw])
      : config.responseType === 'arraybuffer' ? raw : raw.toString('utf8');
  }
  const answer = { data, status: response.status, statusText: '', headers, config, request: {} };
  const validate = config.validateStatus;
  if (!validate || validate(response.status)) return answer;
  const code = response.status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST';
  const message = `Request failed with status code ${response.status}`;
  const AxiosError = await axiosErrorClass(base);
  throw AxiosError ? new AxiosError(message, code, config, answer.request, answer) : plainAxiosError(message, code, config, answer);
}

/** Hand `response` to the caller through the SDK's axios instance. */
function throughAxios(base: AxiosLike, config: any, response: LarkResponse): Promise<any> {
  return base.request({ ...config, adapter: (adapterConfig: any) => axiosResponse(base, adapterConfig, response) });
}

async function networkError(base: AxiosLike, config: any): Promise<Error> {
  const AxiosError = await axiosErrorClass(base);
  return AxiosError ? new AxiosError('Network Error', 'ERR_NETWORK', config, {}) : plainAxiosError('Network Error', 'ERR_NETWORK', config);
}

/** One exchange record for a read that went to Feishu directly. */
export function readExchange(
  appId: string, request: DescribedRequest, status: number, body: unknown, direct: LarkExchange['direct'],
): LarkExchange | undefined {
  const route = matchLarkReadRoute(request.path);
  if (!route) return;
  return {
    appId, exchangeId: randomUUID(), at: Date.now(), method: 'GET', path: request.path, query: request.query,
    status, response: body, operation: 'read', ...locateExchange(appId, 'read', route.params, request, undefined, body),
    ...(direct ? { direct } : {}),
  };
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
  const requestBody = report.operation === 'read' ? undefined : parseBody(config.data);
  const deliver = async (body: unknown) => {
    const stream = config.responseType === 'stream' || config.responseType === 'arraybuffer';
    const response = stream ? { omitted: true, bytes: Number(responseHeaders['content-length']) || 0 } : body;
    if (report.onlySuccess && !(status >= 200 && status < 300 && isRecord(body) && body.code === 0)) return;
    await emitLarkExchange({
      appId, exchangeId: randomUUID(), at: Date.now(), method, path: report.request.path, query: report.request.query,
      ...(requestBody !== undefined ? { requestBody } : {}), status, response,
      operation: report.operation,
      ...locateExchange(appId, report.operation, report.params, report.request, requestBody, body),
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
    } else if (report.operation !== 'read') {
      // No answer: Feishu may or may not have applied the write. Say so in
      // its lane, so a reader of that scope knows its copy may be stale.
      await emitLarkExchange({
        appId, exchangeId: randomUUID(), at: Date.now(), method, path: report.request.path, query: report.request.query,
        ...(requestBody !== undefined ? { requestBody } : {}), status: 0, response: { outcome: 'unknown' },
        operation: report.operation, ...locateExchange(appId, report.operation, report.params, report.request, requestBody, undefined),
      });
    }
    throw error;
  }
  // `$return_headers` was added only to see the headers; give the caller what it asked for.
  const body = isRecord(result) && 'data' in result ? result.data : result;
  responseHeaders = plainHeaders(isRecord(result) ? result.headers : undefined);
  await deliver(body);
  return config.$return_headers ? result : body;
}

const remainingOf = (budget: LarkReadBudget) => Math.max(1, Math.floor(budget.deadlineAt - Date.now()));

/** The URL of `config` with `search` as its whole query. */
function withSearch(url: string, search: string): string {
  const [path] = url.split('?');
  return search ? `${path}?${search}` : path!;
}

/** One raw Feishu list read inside the budget, for page-token translation. */
async function rawListRead(base: AxiosLike, config: any, search: string, budget: LarkReadBudget): Promise<LarkResponse | 'unreachable'> {
  let status = 0;
  try {
    const result = await base.request({
      ...config, url: withSearch(config.url, search), params: undefined, paramsSerializer: undefined,
      responseType: 'text', $return_headers: true, timeout: remainingOf(budget),
      ...(budget.signal ? { signal: budget.signal } : {}),
      validateStatus: (value: number) => { status = value; return true; },
    });
    const raw = Buffer.from(typeof result?.data === 'string' ? result.data : JSON.stringify(result?.data ?? null));
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { body = undefined; }
    return { status, headers: plainHeaders(result?.headers), body, raw };
  } catch (error) {
    if (budget.signal?.aborted) throw error;
    return 'unreachable';
  }
}

/**
 * A read that goes to Feishu itself. A read server's page token cannot go
 * there: it is translated into Feishu reads within the same budget.
 */
async function readDirectly(
  appId: string, base: AxiosLike, config: any, described: DescribedRequest, params: string[],
  direct: LarkExchange['direct'] | undefined, budget: LarkReadBudget,
): Promise<any> {
  const translated = pageTokenBinding(described)
    ? await translatePageToken({ appId, ...described }, search => rawListRead(base, config, search, budget))
    : undefined;
  if (translated === 'unreachable') throw await networkError(base, config);
  if (translated) {
    if (direct && wanted(appId).length) {
      const record = readExchange(appId, described, translated.status, translated.body, direct);
      if (record) await emitLarkExchange(record);
    }
    return throughAxios(base, config, translated);
  }
  const report = direct ? { request: described, operation: 'read' as const, params, direct, onlySuccess: false } : undefined;
  return sendDirect(appId, base, config, 'GET', report);
}

class RouteFallback extends Error {
  constructor(readonly reason: 'fallback' | 'unrouted') { super('lark_read_fallback'); }
}

async function request(appId: string, base: AxiosLike, config: any): Promise<any> {
  const method = httpMethod(config);
  const described = describeLarkRequest(config);
  if (!described) return base.request(config);
  if (method === 'POST' && described.path === '/open-apis/cardkit/v1/cards/id_convert') {
    const result = await base.request(config);
    const body = config.$return_headers && isRecord(result) ? result.data : result;
    const sent = parseBody(config.data);
    if (isRecord(body) && body.code === 0 && isRecord(sent)) rememberCard(appId, body.data?.card_id, sent.message_id);
    return result;
  }
  if (method !== 'GET') {
    const write = larkWriteOperation(method, described.path);
    if (!write) return base.request(config);
    return sendDirect(appId, base, config, method, { request: described, operation: write.operation, params: write.params, onlySuccess: true });
  }
  const route = matchLarkReadRoute(described.path);
  if (!route) return base.request(config);
  const context = readContext.getStore();
  const current = router;
  const pageToken = pageTokenBinding(described) !== undefined;
  // A user's own read, or a read that must not come back to the router.
  const unroutable = !current || context?.unrouted || readsAsUser(config);
  if (unroutable && !pageToken) return base.request(config);
  const signals = [config.signal, context?.deadline?.signal].filter((item): item is AbortSignal => !!item);
  const budget: LarkReadBudget = {
    deadlineAt: Math.min(Date.now() + timeoutOf(config, base), context?.deadline?.at ?? Infinity),
    ...(signals.length ? { signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] } : {}),
  };
  const read: LarkGet = {
    appId, path: described.path, query: described.query, search: described.search,
    ...(header(config.headers, 'range') ? { range: header(config.headers, 'range') } : {}),
    ...(context?.seen?.length ? { seen: [...context.seen] } : {}),
    ...(context?.consumer ? { consumer: context.consumer } : {}),
  };
  let claimed = false;
  if (!unroutable) {
    try { claimed = current!.claims(read); } catch { claimed = false; }
  }
  const directConfig = () => ({
    ...config, timeout: remainingOf(budget),
    ...(budget.signal && budget.signal !== config.signal ? { signal: budget.signal } : {}),
  });
  if (!claimed) return pageToken ? readDirectly(appId, base, directConfig(), described, route.params, undefined, budget) : base.request(config);
  if (context?.live) return readDirectly(appId, base, config, described, route.params, 'live', budget);
  try {
    return await base.request({
      ...config,
      adapter: async (adapterConfig: any) => {
        let outcome: LarkReadOutcome;
        try { outcome = await current!.serve(read, budget); } catch { outcome = { kind: 'direct', reason: 'fallback' }; }
        if (outcome.kind === 'answer') return axiosResponse(base, adapterConfig, outcome.response);
        if (outcome.kind === 'upstream_failed') throw await networkError(base, adapterConfig);
        throw new RouteFallback(outcome.reason);
      },
    });
  } catch (error) {
    if (!(error instanceof RouteFallback)) throw error;
    return readDirectly(appId, base, directConfig(), described, route.params,
      error.reason === 'fallback' ? 'fallback' : undefined, budget);
  }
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
