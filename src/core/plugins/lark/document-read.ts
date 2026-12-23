import { LARK_CODE_FREQUENCY_LIMITED } from '../../../im/lark/lark-errors.js';
import { grantAllows } from '../grants.js';
import { isMessageId, matchLinkedDocumentRoute, WIKI_NODE_PATH } from '../../../im/lark/transport/hooks.js';
import type { HostApiDeps, HostApiResult } from './host-api.js';

type DocumentRoute = NonNullable<ReturnType<typeof matchLinkedDocumentRoute>>;
type DirectGet = (path: string, query: Record<string, string>, template: string) => Promise<HostApiResult>;

const tokenPattern = /^[A-Za-z0-9_-]{1,240}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

// Like the mirror's enrichment job, match the original URL, before any
// normalization of escapes or dot segments. Only the platform client makes
// requests. Nothing in the message selects an upstream host.
function linksTo(item: Record<string, unknown>, brand: 'feishu' | 'lark', kind: 'docx' | 'wiki', token: string): boolean {
  // A forwarded child needs its own proof, even in a multi-item response.
  if (item.msg_type === 'merge_forward') return false;
  const card = item.msg_type === 'interactive';
  const body = record(item.body) && decode(item.body.content);
  if (!record(body)) return false;
  const root = card ? decode(body.json_card ?? body.user_dsl ?? body) : body;
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    if (!record(node)) continue;
    if (card && (node.tag === 'callback' || node.tag === 'action'
      || (typeof node.element_id === 'string' && /^botmux_(?:turn_(?:status|footer|process|timer)|reply_footer)/.test(node.element_id)))) continue;
    for (const [key, value] of Object.entries(node)) {
      if (card && (['callback', 'behaviors', 'actions', 'value', 'multi_url', 'url', '__botmux_card_text__'].includes(key)
        || (node.tag === 'button' && key !== 'text'))) continue;
      if (typeof value !== 'string') { stack.push(value); continue; }
      if (!['text', 'title', 'content', 'href'].includes(key)) continue;
      for (const [url] of value.matchAll(/https:\/\/[^\s<>"'`)\]）】［］｛｝〔〕」』》〉”’“‘！。，、；：？]+/gi)) {
        const link = /^https:\/\/([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)(?::443)?\/(docx|wiki)\/([a-z0-9_-]{1,240})\/?(?:[?#].*)?$/i
          .exec(url.replace(/[.,;:!?}]+$/, ''));
        if (link?.[2] !== kind || link[3] !== token) continue;
        const host = link[1]!.toLowerCase();
        if (host.endsWith(brand === 'feishu' ? '.feishu.cn' : '.larksuite.com') || host.endsWith('.larkoffice.com')) return true;
      }
    }
  }
  return false;
}

// A failed internal lookup may contain message text or an unrelated Wiki
// target. Preserve backoff signals without forwarding its body or raw bytes.
function lookupFailure(result: HostApiResult): HostApiResult | undefined {
  const status = record(result.body) && result.body.code === LARK_CODE_FREQUENCY_LIMITED ? 429 : result.status;
  if (![408, 425, 429].includes(status) && status < 500) return;
  return { status, headers: result.headers, body: { code: -1, msg: 'document_source_unavailable' } };
}

function dataOf(result: HostApiResult) {
  const body = result.body;
  return result.status === 200 && record(body) && body.code === 0 && record(body.data) ? body.data : undefined;
}

/** A source ID selects a message to verify, never a chat to trust. Resolve
 * Wiki targets again for each Docx GET, without sharing authorization across
 * requests, plugins or apps. Undefined means no verified permission. */
export async function readLinkedDocument(
  deps: HostApiDeps, appId: string, pluginId: string, route: DocumentRoute, path: string,
  params: URLSearchParams, read: DirectGet,
): Promise<HostApiResult | undefined> {
  const source = deps.documentSource;
  const message = params.get('botmux_source_message_id');
  const wiki = params.get(route.kind === 'wiki' ? 'token' : 'botmux_source_wiki_token');
  if (!source || !isMessageId(message) || (route.kind === 'wiki' && !wiki)
    || (wiki !== null && !tokenPattern.test(wiki)) || params.size !== (wiki === null ? 1 : 2)) return;
  const grant = deps.grant(appId, pluginId);
  if (!grant?.some(rule => rule.capabilities.includes('lark.read.documents'))) return;
  const allowed = (chat: string) => {
    const current = deps.grant(appId, pluginId);
    const target = { scope: { kind: 'chat' as const, id: chat } };
    return deps.servesApp(appId) && grantAllows(current, 'lark.read', target)
      && grantAllows(current, 'lark.read.documents', target) && !source.isRecalled(appId, chat, message);
  };
  const verifySource = async () => {
    const proof = await read('/open-apis/im/v1/messages/' + message, { card_msg_content_type: 'user_card_content' },
      'GET /open-apis/im/v1/messages/{message_id}');
    const items = dataOf(proof)?.items;
    if (!Array.isArray(items)) return lookupFailure(proof);
    const matches = items.filter(item => record(item) && item.message_id === message);
    const item = matches[0];
    if (matches.length !== 1 || !record(item) || item.deleted !== false || typeof item.chat_id !== 'string'
      || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(item.chat_id) || !allowed(item.chat_id)) return;
    const brand = source.brand(appId);
    if (wiki ? linksTo(item, brand, 'wiki', wiki) : route.kind !== 'wiki' && linksTo(item, brand, 'docx', route.token)) {
      return item.chat_id;
    }
  };
  const chat = await verifySource();
  if (typeof chat !== 'string') return chat;
  if (route.kind !== 'wiki' && wiki) {
    const lookup = await read(WIKI_NODE_PATH, { token: wiki }, 'GET ' + WIKI_NODE_PATH);
    const node = dataOf(lookup)?.node;
    if (!record(node)) return lookupFailure(lookup);
    if ((node.node_token !== undefined && node.node_token !== wiki)
      || node.obj_type !== 'docx' || node.obj_token !== route.token || !allowed(chat)) return;
  }
  const result = await read(path, route.kind === 'wiki' ? { token: wiki! } : {}, route.template);
  if (!allowed(chat)) return;
  if (result.status >= 200 && result.status < 300) {
    if (!record(result.body) || typeof result.body.code !== 'number') return;
    if (result.body.code !== 0) return result;
    const data = dataOf(result);
    if (!data) return;
    if (route.kind === 'wiki' && (!record(data.node)
      || (data.node.node_token !== undefined && data.node.node_token !== wiki))) return;
    if (route.kind === 'metadata' && (!record(data.document)
      || (data.document.document_id !== undefined && data.document.document_id !== route.token))) return;
    if (route.kind === 'raw' && typeof data.content !== 'string') return;
    // The link may have been edited out or recalled while the read was in flight.
    const current = await verifySource();
    if (typeof current !== 'string') return current;
    if (current !== chat) return;
  }
  return result;
}
