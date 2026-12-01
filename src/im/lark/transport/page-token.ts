/**
 * Continuation tokens of list pages a read server answered itself.
 *
 *   page_token = 'bmx1.' + base64url(JSON { v: 1, ct, cid, sort, t, g, st, et, ps })
 *
 * `t` is the `create_time` (ms) of the last item given, `g` the IDs of every
 * given item at exactly `t`, `st`/`et` the request's time window in seconds,
 * `ps` its page size. The continuation is every item after `t` in sort order
 * within the window, plus items at `t` not in `g`.
 *
 * A token without the prefix is Feishu's own. When the read server is gone
 * mid-pagination, the host translates a `bmx1.` token into Feishu reads: a
 * chat container gets a time window from `t`; a thread container (no time
 * window in Feishu) is listed again from its start. Either way the host drops
 * what was already given and pages on until it has `ps` items or the list
 * ends. The page it returns carries Feishu's own `page_token`.
 */
import type { LarkGet, LarkResponse } from './hooks.js';

export const PAGE_TOKEN_PREFIX = 'bmx1.';
type Sort = 'ByCreateTimeAsc' | 'ByCreateTimeDesc';

export interface PageTokenV1 {
  v: 1;
  ct: 'chat' | 'thread';
  cid: string;
  sort: Sort;
  t: number;
  g: string[];
  st: number | null;
  et: number | null;
  ps: number;
}

export function encodePageToken(token: PageTokenV1): string {
  return PAGE_TOKEN_PREFIX + Buffer.from(JSON.stringify(token)).toString('base64url');
}

export function decodePageToken(value: string | undefined): PageTokenV1 | undefined {
  if (!value?.startsWith(PAGE_TOKEN_PREFIX)) return;
  let token: Partial<PageTokenV1>;
  try { token = JSON.parse(Buffer.from(value.slice(PAGE_TOKEN_PREFIX.length), 'base64url').toString('utf8')); } catch { return; }
  const seconds = (item: unknown) => item === null || (Number.isSafeInteger(item) && (item as number) >= 0);
  if (token?.v !== 1 || (token.ct !== 'chat' && token.ct !== 'thread') || typeof token.cid !== 'string' || !token.cid
    || (token.sort !== 'ByCreateTimeAsc' && token.sort !== 'ByCreateTimeDesc')
    || !Number.isSafeInteger(token.t) || !Array.isArray(token.g) || !token.g.every(id => typeof id === 'string')
    || !seconds(token.st) || !seconds(token.et) || !Number.isSafeInteger(token.ps) || token.ps! < 1) return;
  return token as PageTokenV1;
}

/** At most this many Feishu pages for one translated page (a thread relist). */
const MAX_PAGES = 40;
const FEISHU_MAX_PAGE = 50;
const LIST_PATH = '/open-apis/im/v1/messages';

function failure(status: number, msg: string): LarkResponse {
  const body = { code: -1, msg };
  return { status, headers: { 'content-type': 'application/json; charset=utf-8' }, body, raw: Buffer.from(JSON.stringify(body)) };
}

/**
 * Whether this request carries a read server's token for the list it came
 * from. A token presented on another route or another container is refused.
 */
export function pageTokenBinding(request: Pick<LarkGet, 'path' | 'query'>): PageTokenV1 | 'mismatch' | undefined {
  const value = request.query.page_token;
  if (!value?.startsWith(PAGE_TOKEN_PREFIX)) return;
  const token = decodePageToken(value);
  if (!token || request.path !== LIST_PATH) return 'mismatch';
  const { container_id_type: type, container_id: id, sort_type: sort, start_time: start, end_time: end, page_size: size } = request.query;
  const seconds = (value: number | null) => value === null ? undefined : String(value);
  if ((type !== undefined && type !== token.ct) || (id !== undefined && id !== token.cid)
    || (sort !== undefined && sort !== token.sort)
    // The window and page size of the request the token continues.
    || start !== seconds(token.st) || end !== seconds(token.et)
    || (size !== undefined && Number(size) !== token.ps)) return 'mismatch';
  return token;
}

/**
 * Answer a list read whose `page_token` is a read server's, from Feishu.
 * `read` performs one Feishu list read with the given query; it gets the
 * caller's deadline. Each Feishu page asks only for the rows still missing,
 * so the answer never holds more than `ps` rows past the position. If the scan
 * budget ends before the position is reached, the answer is a retryable
 * failure, never an empty page that looks like the end of the list.
 */
export async function translatePageToken(
  request: LarkGet, read: (search: string) => Promise<LarkResponse | 'unreachable'>,
): Promise<LarkResponse | 'unreachable' | undefined> {
  const token = pageTokenBinding(request);
  if (!token) return;
  if (token === 'mismatch') return failure(400, 'page_token does not belong to this list');
  const asc = token.sort === 'ByCreateTimeAsc';
  const base = new URLSearchParams(request.search);
  for (const key of ['page_token', 'start_time', 'end_time', 'sort_type', 'container_id', 'container_id_type', 'page_size']) {
    base.delete(key);
  }
  base.set('container_id_type', token.ct);
  base.set('container_id', token.cid);
  base.set('sort_type', token.sort);
  if (token.ct === 'chat') {
    const boundary = String(Math.floor(token.t / 1000));
    if (asc) {
      base.set('start_time', boundary);
      if (token.et !== null) base.set('end_time', String(token.et));
    } else {
      base.set('end_time', boundary);
      if (token.st !== null) base.set('start_time', String(token.st));
    }
  }
  const given = new Set(token.g);
  const createdAt = (item: { create_time?: unknown }) => Number(item.create_time);
  const reached = (item: { create_time?: unknown }) => asc ? createdAt(item) >= token.t : createdAt(item) <= token.t;
  const after = (item: { create_time?: unknown; message_id?: unknown }) => {
    const at = createdAt(item);
    if (!Number.isFinite(at)) return false;
    if (at === token.t) return !given.has(String(item.message_id));
    return asc ? at > token.t : at < token.t;
  };
  const inWindow = (item: { create_time?: unknown }) => {
    const seconds = Math.floor(createdAt(item) / 1000);
    return (token.st === null || seconds >= token.st) && (token.et === null || seconds <= token.et);
  };
  const items: unknown[] = [];
  let pageToken: string | undefined;
  let hasMore = false;
  let positioned = token.ct === 'chat';
  let last: LarkResponse | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams(base);
    // Before the position every row of the relist is skipped: ask for full pages.
    query.set('page_size', String(Math.min(FEISHU_MAX_PAGE, positioned ? token.ps - items.length : FEISHU_MAX_PAGE)));
    if (pageToken) query.set('page_token', pageToken);
    let response = await read(query.toString());
    if (response === 'unreachable') return response;
    let body = response.body as { code?: unknown; data?: { items?: unknown[]; has_more?: unknown; page_token?: unknown } };
    if (response.status !== 200 || body?.code !== 0) return response;
    const wanted = token.ps - items.length;
    let rows = body.data?.items ?? [];
    const eligible = (row: unknown) => after(row as never) && inWindow(row as never);
    if (rows.filter(eligible).length > wanted) {
      // This page crosses the position with more rows than are missing. Its
      // cursor points past all of them, so ask for the same page again, cut
      // right after the last row needed: Feishu's next cursor then starts
      // with the first row not given.
      let seen = 0;
      const cut = rows.findIndex(row => eligible(row) && ++seen === wanted) + 1;
      const again = new URLSearchParams(query);
      again.set('page_size', String(cut));
      const trimmed = await read(again.toString());
      if (trimmed === 'unreachable') return trimmed;
      const trimmedBody = trimmed.body as typeof body;
      if (trimmed.status !== 200 || trimmedBody?.code !== 0) return trimmed;
      response = trimmed;
      body = trimmedBody;
      rows = body.data?.items ?? [];
    }
    last = response;
    for (const item of rows) {
      if (reached(item as never)) positioned = true;
      if (eligible(item) && items.length < token.ps) items.push(item);
    }
    hasMore = body.data?.has_more === true;
    pageToken = typeof body.data?.page_token === 'string' ? body.data.page_token : undefined;
    if (items.length >= token.ps || !hasMore || !pageToken) break;
  }
  if (!positioned && hasMore && pageToken) return failure(503, 'page_token translation did not reach its position; retry');
  const lastBody = last?.body as { msg?: unknown } | undefined;
  const body = { code: 0, msg: typeof lastBody?.msg === 'string' ? lastBody.msg : 'success',
    data: { has_more: hasMore && !!pageToken, ...(hasMore && pageToken ? { page_token: pageToken } : {}), items } };
  return { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body, raw: Buffer.from(JSON.stringify(body)) };
}
