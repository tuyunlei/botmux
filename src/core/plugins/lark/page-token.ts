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
import type { LarkGet, LarkResponse } from '../../../im/lark/transport/hooks.js';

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

/**
 * Answer a list read whose `page_token` is a read server's, from Feishu.
 * `read` performs one Feishu list read with the given query.
 */
export async function translatePageToken(
  request: LarkGet, token: PageTokenV1, read: (search: string) => Promise<LarkResponse | 'unreachable'>,
): Promise<LarkResponse | 'unreachable'> {
  const asc = token.sort === 'ByCreateTimeAsc';
  const base = new URLSearchParams(request.search);
  for (const key of ['page_token', 'start_time', 'end_time', 'sort_type', 'container_id', 'container_id_type', 'page_size']) {
    base.delete(key);
  }
  base.set('container_id_type', token.ct);
  base.set('container_id', token.cid);
  base.set('sort_type', token.sort);
  base.set('page_size', String(Math.min(FEISHU_MAX_PAGE, token.ps)));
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
  const after = (item: { create_time?: unknown; message_id?: unknown }) => {
    const at = Number(item.create_time);
    if (!Number.isFinite(at)) return false;
    if (at === token.t) return !given.has(String(item.message_id));
    return asc ? at > token.t : at < token.t;
  };
  const inWindow = (item: { create_time?: unknown }) => {
    const seconds = Math.floor(Number(item.create_time) / 1000);
    return (token.st === null || seconds >= token.st) && (token.et === null || seconds <= token.et);
  };
  const items: unknown[] = [];
  let pageToken: string | undefined;
  let hasMore = false;
  let last: LarkResponse | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams(base);
    if (pageToken) query.set('page_token', pageToken);
    const response = await read(query.toString());
    if (response === 'unreachable') return response;
    const body = response.body as { code?: unknown; data?: { items?: unknown[]; has_more?: unknown; page_token?: unknown } };
    if (response.status !== 200 || body?.code !== 0) return response;
    last = response;
    for (const item of body.data?.items ?? []) {
      if (after(item as never) && inWindow(item as never)) items.push(item);
    }
    hasMore = body.data?.has_more === true;
    pageToken = typeof body.data?.page_token === 'string' ? body.data.page_token : undefined;
    if (items.length >= token.ps || !hasMore || !pageToken) break;
  }
  const lastBody = last?.body as { msg?: unknown } | undefined;
  return {
    status: 200, headers: last?.headers ?? { 'content-type': 'application/json' },
    body: { code: 0, msg: typeof lastBody?.msg === 'string' ? lastBody.msg : 'success',
      data: { has_more: hasMore && !!pageToken, ...(hasMore && pageToken ? { page_token: pageToken } : {}), items } },
  };
}
