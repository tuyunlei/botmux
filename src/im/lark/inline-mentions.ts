/**
 * Inline `@Name` → Lark `<at id=…>` rewriting for outgoing card bodies.
 *
 * When `botmux send --mention 'open_id:Name'` registers a name↔open_id map, the
 * model can write `@Name` anywhere in the prose and we rewrite it in place into
 * a real `<at id=open_id></at>` so the mention renders exactly where it was
 * written (next to the relevant line) instead of being dangled in the footer.
 * The open_ids that were inlined are returned so the caller can drop them from
 * the footer `发送给：` addressing line (no double @).
 *
 * Boundary (see `mentionNamePattern`):
 *   - lookbehind `(?<![A-Za-z0-9_])` blocks only ASCII word chars, so an
 *     email-/handle-like `user@Owner` / `a@张三` is rejected, while a natural
 *     `负责人 @张三` and a CJK-prefixed `看看@张三` are accepted (CJK isn't an
 *     ASCII word char);
 *   - after a name ending in CJK, no letter/digit may follow, so `@张三丰` won't
 *     half-match name "张三"; after a name ending in a Latin letter/digit, no
 *     non-CJK letter/digit may follow, so `@Owner2` won't half-match "Owner"
 *     while `@Alice看一下` still names "Alice" (the script change ends the name).
 *
 * Prefix collisions (one registered name is a string-prefix of another, e.g.
 * `Claude` / `Claude-Code`) are resolved by trying the LONGER name first — the
 * alternation is built length-descending, mirroring the `@BotName` matcher's
 * sorted iteration. The lookahead alone is not enough: it only forces the
 * longer match when the next char is itself a letter/digit (`@张三丰`); when the
 * separator is `-`/space/emoji (`@Claude-Code`) the short name's lookahead would
 * otherwise pass and win, @-ing the wrong target and footer-mismatching.
 *
 * Markdown code (inline spans and fenced blocks, see `codeSpanRanges`), URLs,
 * email addresses and existing `<at>` tags are left verbatim: an `@Name` quoted
 * in code is an example, not a mention, and the prose scanner already ignores it
 * when deciding whom to auto-mention.
 *
 * This replaces the previous `@(name)\b` matcher whose `\b` word boundary never
 * matched after a CJK character — pure-Chinese display names (`@张三`) silently
 * fell through to the footer and never rendered inline.
 */
import { codeSpanRanges } from '../../utils/markdown-code.js';

export interface NamedMention {
  open_id: string;
  name: string;
}

export interface InlineMentionResult {
  /** Body text with matched `@Name` rewritten to `<at id=…></at>`. */
  text: string;
  /** open_ids that were inlined into the body (skip these in the footer). */
  usedIds: Set<string>;
}

export interface InlineCardMentionResult {
  card: Record<string, unknown>;
  usedIds: Set<string>;
}

/** Han, kana and Hangul: scripts written without spaces between words. */
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
const CJK_CHAR = new RegExp(`[${CJK}]`, 'u');

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The boundary after a name. A name ending in a CJK character may not be
 * followed by any letter or digit (`@张三丰` is not `@张三`); a name ending in a
 * Latin letter or digit may not be followed by another one (`@Owner2` is not
 * `@Owner`), but a CJK character after it is a script change and ends the name
 * (`@Alice看一下`).
 */
function nameBoundary(name: string): string {
  return CJK_CHAR.test(name.slice(-1))
    ? '(?![\\p{L}\\p{N}_])'
    : `(?!(?![${CJK}])[\\p{L}\\p{N}_])`;
}

/**
 * One regex matching `@` + any of `names`, longest first (see the prefix
 * collision note above), each with its own trailing boundary. The `@` may not
 * follow an ASCII word character (`user@Owner`, `a@张三`). The whole match is
 * `@` + the name as written; the boundaries are zero-width.
 */
export function mentionNamePattern(names: Iterable<string>): RegExp | undefined {
  const unique = [...new Set([...names].map(name => name.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (unique.length === 0) return undefined;
  const alternation = unique.map(name => `${escapeRegExp(name)}${nameBoundary(name)}`).join('|');
  return new RegExp(`(?<![A-Za-z0-9_])@(?:${alternation})`, 'giu');
}

const URL_PATTERN = /\b(?:https?|ftp):\/\/[^\s<>"'`]+|\bwww\.[^\s<>"'`]+/gi;
const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu;
const AT_TAG_PATTERN = /<at\b[^>]*>[\s\S]*?<\/at>/gi;

/**
 * `[start, end)` ranges where an `@` is never a mention: Markdown code (inline
 * spans and fenced blocks), URLs, email addresses and existing `<at>` tags.
 */
export function mentionProtectedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [...codeSpanRanges(text)];
  for (const pattern of [URL_PATTERN, EMAIL_PATTERN, AT_TAG_PATTERN]) {
    for (const m of text.matchAll(pattern)) ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

export function rangeTouches(ranges: Array<[number, number]>, from: number, to: number): boolean {
  return ranges.some(([start, end]) => from < end && to > start);
}

export function applyInlineMentions(
  text: string,
  mentions: NamedMention[],
  /** Mention markup; defaults to the card form `<at id=…></at>`. Text and
   *  post messages pass `imMentionTag` (`<at user_id="…">Name</at>`). */
  render: (openId: string, name: string) => string = openId => `<at id=${openId}></at>`,
): InlineMentionResult {
  const usedIds = new Set<string>();
  const named = mentions.filter(m => m.name?.trim());
  if (named.length === 0 || !text.includes('@')) return { text, usedIds };

  // Lowercased lookup map; the `i` flag means the matched text may differ in
  // case from the registered name. The first mention registering a name wins.
  const map = new Map<string, NamedMention>();
  for (const m of named) {
    const key = m.name.trim().toLowerCase();
    if (!map.has(key)) map.set(key, m);
  }
  const pattern = mentionNamePattern(named.map(m => m.name))!;

  // Match the whole text and drop any match that touches code, a URL, an email
  // address or an existing <at> tag.
  const protectedRanges = mentionProtectedRanges(text);
  const out = text.replace(pattern, (full: string, offset: number) => {
    if (rangeTouches(protectedRanges, offset, offset + full.length)) return full;
    const mention = map.get(full.slice(1).toLowerCase());
    if (!mention) return full;
    usedIds.add(mention.open_id);
    const displayName = named.find(m => m.open_id === mention.open_id)?.name ?? mention.name;
    return render(mention.open_id, displayName);
  });

  return { text: out, usedIds };
}

/** Text of every Markdown node in a custom card (Card 2.0 `markdown`, legacy `lark_md`). */
export function cardMarkdownTexts(card: unknown): string[] {
  const out: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (!value || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    if ((node.tag === 'markdown' || node.tag === 'lark_md') && typeof node.content === 'string') out.push(node.content);
    for (const [key, child] of Object.entries(node)) {
      // Callback values and chart datasets can contain objects shaped like
      // Markdown elements, but Feishu never renders them as card Markdown.
      if (key === 'behaviors' || key === 'chart_spec') continue;
      if (key === 'value' && typeof node.tag === 'string') continue;
      visit(child);
    }
  };
  visit(card);
  return out;
}

/**
 * Apply the same named-mention rewriting to every Markdown text node in a
 * custom card. Supports Card 2.0 `markdown` elements and legacy `lark_md`
 * text nodes while leaving plain-text labels and callback values untouched.
 */
export function applyInlineMentionsToCard(
  card: Record<string, unknown>,
  mentions: NamedMention[],
): InlineCardMentionResult {
  const cloned = structuredClone(card);
  const usedIds = new Set<string>();

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    if ((node.tag === 'markdown' || node.tag === 'lark_md') && typeof node.content === 'string') {
      const result = applyInlineMentions(node.content, mentions);
      node.content = result.text;
      for (const id of result.usedIds) usedIds.add(id);
    }
    for (const child of Object.values(node)) visit(child);
  };

  visit(cloned);
  return { card: cloned, usedIds };
}
