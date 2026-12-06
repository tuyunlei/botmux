/**
 * A plugin asks for the titles of the Feishu documents linked in one message:
 *
 *   GET /api/plugins/lark/v1/message-doc-titles/{message_id}
 *
 * The plugin names only the message. The host reads it the way the plugin's
 * own `lark.read` of that message would go (same read server, grant and chat
 * check, ledger), takes the document links from the message itself, and looks
 * up each title with the bot's tenant identity. The plugin needs
 * `lark.read.doc_titles` for the message's chat as well. It gets titles only,
 * never document content, never the message, and cannot name a document.
 *
 * Answer: `{ code: 0, data: { message_id, chat_id, deleted, truncated, links } }`;
 * each link is `{ url, kind, token, title }` or `{ url, kind, token, missing }`
 * with `missing` one of `forbidden`, `not_found`, `unsupported`, `unavailable`.
 * A message that cannot be read returns that read's own refusal or Feishu error.
 */
import type { IncomingMessage } from 'node:http';
import { grantAllows } from '../grants.js';
import { isMessageId, type LarkReadBudget } from '../../../im/lark/transport/hooks.js';
import {
  extractDocumentLinks, type DocumentLink, type DocumentTitleResult,
} from '../../../services/message-listener-document-titles.js';
import {
  authenticate, denied, handlePluginLarkRead, PLUGIN_DOC_TITLES_PREFIX, PLUGIN_LARK_READ_PREFIX, readBudget, readReason,
  type HostApiDeps, type HostApiResult, type ReadReason,
} from './host-api.js';

/** Links looked up per message; more are reported as `truncated`. */
export const MAX_TITLED_LINKS = 20;

export interface DocTitlesDeps extends HostApiDeps {
  brand(appId: string): 'feishu' | 'lark';
  documentTitle(appId: string, link: DocumentLink, context: { pluginId: string; reason: ReadReason; budget: LarkReadBudget }):
    Promise<DocumentTitleResult>;
}

/** Every string in a message's `body.content` (text, post, card JSON), one per line. */
export function messageStrings(content: unknown): string {
  let parsed: unknown = content;
  if (typeof content === 'string') {
    try { parsed = JSON.parse(content); } catch { return content; }
  }
  const out: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(parsed);
  return out.join('\n');
}

export async function handlePluginDocTitles(
  req: Pick<IncomingMessage, 'headers' | 'url' | 'method'>, deps: DocTitlesDeps, signal?: AbortSignal,
): Promise<HostApiResult> {
  const budget = readBudget(req, (deps.now ?? Date.now)(), signal);
  const caller = authenticate(req, deps);
  if ('status' in caller) return caller;
  const { pluginId, appId } = caller;
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const messageId = url.pathname.slice(PLUGIN_DOC_TITLES_PREFIX.length);
  if (!url.pathname.startsWith(PLUGIN_DOC_TITLES_PREFIX) || !isMessageId(messageId) || url.search) return denied('route');
  const grant = deps.grant(appId, pluginId);
  if (!grant?.some(rule => rule.capabilities.includes('lark.read.doc_titles'))) return denied('grant');

  // The plugin's own read of the message, with every check that read has.
  const read = await handlePluginLarkRead({
    method: 'GET', headers: req.headers,
    url: `${PLUGIN_LARK_READ_PREFIX}/open-apis/im/v1/messages/${messageId}?card_msg_content_type=user_card_content`,
  }, deps, signal);
  const body = read.body as { code?: unknown; data?: { items?: unknown } } | undefined;
  if (read.status !== 200 || body?.code !== 0) return read;
  const items = Array.isArray(body.data?.items) ? body.data.items as Array<Record<string, any>> : [];
  const item = items.find(entry => entry?.message_id === messageId);
  const chat = item?.chat_id;
  if (typeof chat !== 'string') return denied('scope');
  if (!grantAllows(grant, 'lark.read.doc_titles', { scope: { kind: 'chat', id: chat } })) return denied('scope');

  // Card markdown often writes a link as `[url](url)`: split at the brackets so
  // each URL stands alone, as the Router's old document cache read them.
  const text = messageStrings(item?.body?.content).replace(/[[\]()`]/g, ' ');
  const found = extractDocumentLinks(text, deps.brand(appId), { limit: MAX_TITLED_LINKS + 1 });
  const reason = readReason(req);
  const links = await Promise.all(found.slice(0, MAX_TITLED_LINKS)
    .map(link => deps.documentTitle(appId, link, { pluginId, reason, budget })));
  return {
    status: 200, headers: { 'content-type': 'application/json' },
    body: { code: 0, data: {
      message_id: messageId, chat_id: chat, deleted: item?.deleted === true,
      truncated: found.length > MAX_TITLED_LINKS, links,
    } },
  };
}
