import { getBot, getBotClient } from '../bot-registry.js';
import { normalizeBrand } from '../im/lark/lark-hosts.js';

export type DocumentLinkKind = 'docx' | 'wiki' | 'sheets' | 'base';
export interface DocumentLink { url: string; kind: DocumentLinkKind; token: string; }
export interface ListenerDocumentLink extends DocumentLink { kind: 'docx' | 'wiki'; }

/** Why a linked document has no title: Feishu refused the bot, the document
 * does not exist, its type has no title metadata, or the title could not be
 * obtained now (network, throttling, an empty title). */
export type DocumentTitleMissing = 'forbidden' | 'not_found' | 'unsupported' | 'unavailable';
export type DocumentTitleResult = DocumentLink & ({ title: string } | { missing: DocumentTitleMissing });

/** One Feishu call with the bot's tenant identity. */
export type TenantRequest = (config: { method: 'GET' | 'POST'; url: string; params?: object; data?: object }) => Promise<any>;

export const DOCUMENT_LINK_KINDS: readonly DocumentLinkKind[] = ['docx', 'wiki', 'sheets', 'base'];
const LISTENER_KINDS: readonly DocumentLinkKind[] = ['docx', 'wiki'];
const MAX_DOCUMENT_LINKS_PER_MESSAGE = 5;
const DOCUMENT_PATH = /^\/(docx|wiki|sheets|base)\/([A-Za-z0-9]+)(?:\/|$)/;
const TRAILING_URL_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', '。', '，', '；', '：', '！', '？', ')', ']', '}']);
/** `drive/v1/metas/batch_query` type for each link kind (wiki resolves to its node's type). */
const META_TYPE: Record<Exclude<DocumentLinkKind, 'wiki'>, string> = { docx: 'docx', sheets: 'sheet', base: 'bitable' };
const FORBIDDEN_CODES = new Set([131006, 970003, 99991672]);
const NOT_FOUND_CODES = new Set([131005, 970005]);
const UNSUPPORTED_CODES = new Set([970002]);

function trustedDocumentHost(hostname: string, brand: 'feishu' | 'lark'): boolean {
  const suffixes = brand === 'lark' ? ['larksuite.com', 'larkoffice.com'] : ['feishu.cn', 'larkoffice.com'];
  return suffixes.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`));
}

/** Only parses strictly validated URLs; message content never selects a host
 * for API traffic and is never fetched directly. */
export function extractDocumentLinks(
  text: string, brand: 'feishu' | 'lark',
  options: { kinds?: readonly DocumentLinkKind[]; limit?: number } = {},
): DocumentLink[] {
  const kinds = options.kinds ?? DOCUMENT_LINK_KINDS;
  const limit = options.limit ?? MAX_DOCUMENT_LINKS_PER_MESSAGE;
  const links: DocumentLink[] = [];
  const seen = new Set<string>();
  for (const raw of text.match(/https:\/\/[^\s<>'"）】]+/g) ?? []) {
    // A URL can be rendered from post `a.text` as `label (URL)` or occur at
    // the end of normal prose.  Trim only terminal punctuation; the parsed
    // pathname still has to satisfy the strict document path/token grammar.
    let candidate = raw;
    let parsed: URL | undefined;
    let match: RegExpMatchArray | null = null;
    while (candidate) {
      try { parsed = new URL(candidate); } catch { parsed = undefined; }
      match = parsed?.pathname.match(DOCUMENT_PATH) ?? null;
      if (parsed && match) break;
      if (!TRAILING_URL_PUNCTUATION.has(candidate.at(-1) ?? '')) break;
      candidate = candidate.slice(0, -1);
    }
    if (!parsed || !match || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !trustedDocumentHost(parsed.hostname, brand)) continue;
    const kind = match[1] as DocumentLinkKind;
    const token = match[2];
    if (!kinds.includes(kind) || seen.has(`${kind}:${token}`)) continue;
    seen.add(`${kind}:${token}`);
    links.push({ url: parsed.toString(), kind, token });
    if (links.length >= limit) break;
  }
  return links;
}

export function extractListenerDocumentLinks(text: string, brand: 'feishu' | 'lark'): ListenerDocumentLink[] {
  return extractDocumentLinks(text, brand, { kinds: LISTENER_KINDS }) as ListenerDocumentLink[];
}

class TitleMissing extends Error {
  constructor(readonly missing: DocumentTitleMissing) { super(missing); }
}

/** A Feishu error (thrown by the SDK or answered with a non-zero code) as a missing reason. */
export function missingReason(error: unknown): DocumentTitleMissing {
  if (error instanceof TitleMissing) return error.missing;
  const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } } | undefined)?.response;
  const code = response?.data?.code;
  if (typeof code === 'number') {
    if (FORBIDDEN_CODES.has(code)) return 'forbidden';
    if (NOT_FOUND_CODES.has(code)) return 'not_found';
    if (UNSUPPORTED_CODES.has(code)) return 'unsupported';
  }
  if (response?.status === 403) return 'forbidden';
  if (response?.status === 404) return 'not_found';
  return 'unavailable';
}

function codeFailure(response: any): TitleMissing | undefined {
  return typeof response?.code === 'number' && response.code !== 0
    ? new TitleMissing(missingReason({ response: { data: { code: response.code } } })) : undefined;
}

async function fileTitle(request: TenantRequest, token: string, type: string): Promise<string> {
  const response = await request({
    method: 'POST',
    url: '/open-apis/drive/v1/metas/batch_query',
    data: { request_docs: [{ doc_token: token, doc_type: type }] },
  });
  const failure = codeFailure(response);
  if (failure) throw failure;
  const title = response?.data?.metas?.[0]?.title;
  if (typeof title === 'string' && title.trim()) return title.trim();
  const failed = response?.data?.failed_list?.[0]?.code;
  throw new TitleMissing(typeof failed === 'number' ? missingReason({ response: { data: { code: failed } } }) : 'unavailable');
}

async function wikiTitle(request: TenantRequest, token: string): Promise<string> {
  const response = await request({
    method: 'GET', url: '/open-apis/wiki/v2/spaces/get_node', params: { token, obj_type: 'wiki' },
  });
  const failure = codeFailure(response);
  if (failure) throw failure;
  const node = response?.data?.node;
  if (typeof node?.obj_token !== 'string' || typeof node?.obj_type !== 'string') throw new TitleMissing('unavailable');
  return fileTitle(request, node.obj_token, node.obj_type);
}

const tenantRequest = (larkAppId: string): TenantRequest => config => getBotClient(larkAppId).request(config);

/** Tenant-only metadata lookup of one link: its title, or why there is none.
 * Do not reuse doc-comment's user-first flow: sender/user credentials are
 * intentionally not an authority source here. */
export async function resolveDocumentTitle(
  larkAppId: string, link: DocumentLink, request: TenantRequest = tenantRequest(larkAppId),
): Promise<DocumentTitleResult> {
  try {
    const title = link.kind === 'wiki'
      ? await wikiTitle(request, link.token)
      : await fileTitle(request, link.token, META_TYPE[link.kind]);
    return { ...link, title };
  } catch (error) {
    return { ...link, missing: missingReason(error) };
  }
}

/** Titles of the docx and wiki links in a listener's message; failures
 * (permission, quota, network) are skipped so local matching still works. */
export async function resolveListenerDocumentTitles(larkAppId: string, text: string): Promise<string[]> {
  const bot = getBot(larkAppId);
  const links = extractListenerDocumentLinks(text, normalizeBrand(bot.config.brand));
  const titles: string[] = [];
  for (const link of links) {
    const result = await resolveDocumentTitle(larkAppId, link);
    if ('title' in result) titles.push(result.title);
  }
  return titles;
}
