/**
 * Message type for an ordinary `botmux send` body: plain text, rich text
 * (post) or an interactive card.
 *
 * The choice is deterministic and made from the Markdown structure alone
 * (markdown-it, the parser the card renderer already uses): no model
 * judgement, no length threshold.
 *
 * - **text**: nothing but words, line breaks, @ mentions and bare links.
 * - **post**: bold, italic, strikethrough, inline code, fenced code, quotes,
 *   lists, rules, labelled links and inline images (`--images` keys). Feishu's
 *   post `md` tag renders these (CommonMark + GFM per the message-content
 *   docs).
 * - **card**: headings, tables, task lists, raw HTML-style tags (`<font>`,
 *   `<at>` written by hand…), indented code, charts, local links, image rows or
 *   sized images — anything the card renderer handles that post does not
 *   render the same way.
 *
 * When unsure, the body falls *up* a tier: raw `**`, `~~`, link syntax or a
 * pipe-table row in a plain message is a visible failure, a card for a plain
 * message is only a cosmetic one.
 */
import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import { codeSpanRanges } from '../../utils/markdown-code.js';
import { VEGA_LITE_FENCE_LANGS } from './vega-lite-chart.js';
import { FEISHU_IMG_KEY } from './card-markdown-image-references.js';

export type SendFormat = 'card' | 'auto';
export type SendTier = 'text' | 'post' | 'card';
export const SEND_FORMATS: readonly SendFormat[] = ['card', 'auto'];
export const SEND_FORMAT_FLAG_VALUES = ['auto', 'text', 'post', 'card'] as const;
export type SendFormatFlag = typeof SEND_FORMAT_FLAG_VALUES[number];

export interface SendTierDecision {
  tier: SendTier;
  /** Short machine-readable reasons for the highest tier reached. */
  reasons: string[];
}

// html: true so hand-written tags (`<font>`, `<at>`, `<u>`) surface as
// html_inline/html_block tokens instead of hiding inside text.
const parser = new MarkdownIt({ html: true, linkify: false, breaks: false });
// Accept every scheme: this parser only classifies; the card path decides
// what a local or unusual link becomes.
parser.validateLink = () => true;

const IMG_PLACEHOLDER = /^img:\d+$/;
const TASK_ITEM = /^\[[ xX]\](?:\s|$)/;
const TABLE_ROW = /^\s*\|.*\|\s*$/m;
const PIPE_ROW = /^[^|\n]*\|[^|\n]*\|[^\n]*$/m;
const RAW_EMPHASIS = /\*\*|__|~~/;
const RAW_LINK = /\]\(/;
const RAW_ESCAPE = /\\[!-/:-@[-`{-~]/;
const RAW_ENTITY = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i;

function rank(tier: SendTier): number {
  return tier === 'text' ? 0 : tier === 'post' ? 1 : 2;
}

class Decision {
  tier: SendTier = 'text';
  reasons: string[] = [];
  raise(tier: SendTier, reason: string): void {
    if (rank(tier) > rank(this.tier)) {
      this.tier = tier;
      this.reasons = [reason];
    } else if (tier === this.tier && tier !== 'text' && !this.reasons.includes(reason)) {
      this.reasons.push(reason);
    }
  }
  get result(): SendTierDecision {
    return { tier: this.tier, reasons: this.tier === 'text' ? [] : this.reasons };
  }
}

function isWebHref(href: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(href);
}

function classifyInline(children: Token[] | null, decision: Decision): void {
  if (!children) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    switch (child.type) {
      case 'text':
      case 'softbreak':
        break;
      case 'hardbreak':
        // Two trailing spaces read the same in a plain message; a trailing
        // backslash would show.
        if (child.markup === '\\') decision.raise('post', 'hardbreak');
        break;
      case 'text_special':
        decision.raise('post', child.info === 'entity' ? 'entity' : 'escape');
        break;
      case 'strong_open':
      case 'em_open':
        decision.raise('post', 'emphasis');
        break;
      case 's_open':
        decision.raise('post', 'strikethrough');
        break;
      case 'code_inline':
        decision.raise('post', 'inline_code');
        break;
      case 'link_open': {
        const href = child.attrGet('href') ?? '';
        if (!isWebHref(href)) decision.raise('card', 'local_link');
        else decision.raise('post', child.markup === 'autolink' ? 'autolink' : 'link');
        break;
      }
      case 'image': {
        const src = child.attrGet('src') ?? '';
        if (IMG_PLACEHOLDER.test(src) || FEISHU_IMG_KEY.test(src)) decision.raise('post', 'image');
        else decision.raise('card', 'external_image');
        break;
      }
      case 'html_inline':
        decision.raise('card', 'html');
        break;
      case 'strong_close':
      case 'em_close':
      case 's_close':
      case 'link_close':
        break;
      default:
        decision.raise('card', `inline:${child.type}`);
    }
  }
}

/** Remove Markdown code so raw-syntax probes only look at prose. */
function prose(text: string): string {
  let out = '';
  let last = 0;
  for (const [start, end] of codeSpanRanges(text)) {
    out += text.slice(last, start) + ' ';
    last = end;
  }
  return out + text.slice(last);
}

/**
 * Classify a Markdown body. `imageCount` is the number of `--images`
 * attachments: images not referenced by a placeholder are appended to the
 * body, so they make it at least post.
 */
export function classifySendBody(markdown: string, opts: { imageCount?: number } = {}): SendTierDecision {
  const decision = new Decision();
  if ((opts.imageCount ?? 0) > 0) decision.raise('post', 'image');
  // Grouped placeholders become side-by-side image rows, a card layout.
  if (/!\[[^\]]*\]\(img:\d+(?:\s*,\s*\d+)+\)/.test(markdown)) decision.raise('card', 'image_row');
  if (!markdown.trim()) return decision.result;

  const tokens = parser.parse(markdown, {});
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    switch (token.type) {
      case 'paragraph_open':
      case 'paragraph_close':
      case 'bullet_list_close':
      case 'ordered_list_close':
      case 'list_item_close':
      case 'blockquote_close':
        break;
      case 'inline':
        classifyInline(token.children, decision);
        break;
      case 'heading_open':
        decision.raise('card', 'heading');
        break;
      case 'heading_close':
        break;
      case 'table_open':
        decision.raise('card', 'table');
        while (i < tokens.length && tokens[i].type !== 'table_close') i++;
        break;
      case 'code_block':
        decision.raise('card', 'indented_code');
        break;
      case 'fence': {
        const lang = (token.info || '').trim().split(/\s+/)[0]!.toLowerCase();
        if (VEGA_LITE_FENCE_LANGS.has(lang)) decision.raise('card', 'chart');
        else decision.raise('post', 'code_block');
        break;
      }
      case 'blockquote_open':
        decision.raise('post', 'quote');
        break;
      case 'bullet_list_open':
      case 'ordered_list_open':
        decision.raise('post', 'list');
        break;
      case 'list_item_open': {
        // A task item is `- [ ] …`; post shows only a static box, cards are
        // what the renderer has always produced for it.
        const inline = tokens.slice(i + 1, i + 4).find(t => t.type === 'inline');
        if (inline && TASK_ITEM.test(inline.content)) decision.raise('card', 'task_list');
        break;
      }
      case 'hr':
        decision.raise('post', 'rule');
        break;
      case 'html_block':
        decision.raise('card', 'html');
        break;
      default:
        if (!token.type.endsWith('_close')) decision.raise('card', `block:${token.type}`);
    }
  }

  // Fall up when the raw text still carries syntax the parse did not pair
  // (for example `**说明：**正文`): a plain message must never show it, and
  // Feishu's text type would interpret some of it on its own.
  const outsideCode = prose(markdown);
  if (decision.tier === 'text') {
    if (RAW_EMPHASIS.test(outsideCode)) decision.raise('post', 'raw_emphasis');
    if (RAW_LINK.test(outsideCode)) decision.raise('post', 'raw_link');
    if (RAW_ESCAPE.test(outsideCode)) decision.raise('post', 'escape');
    if (RAW_ENTITY.test(outsideCode)) decision.raise('post', 'entity');
  }
  if (TABLE_ROW.test(outsideCode) || (decision.tier !== 'card' && looksLikePipeTable(outsideCode))) {
    decision.raise('card', 'table_like');
  }
  return decision.result;
}

/** Two consecutive lines with at least two pipes each read as a table. */
function looksLikePipeTable(text: string): boolean {
  const lines = text.split('\n');
  for (let i = 0; i + 1 < lines.length; i++) {
    if (PIPE_ROW.test(lines[i]) && PIPE_ROW.test(lines[i + 1])) return true;
  }
  return false;
}

/** `@` mention markup for text and post messages (cards use `<at id=…>`). */
export function imMentionTag(openId: string, name?: string): string {
  const label = (name ?? '').replace(/[<>]/g, '');
  return `<at user_id="${openId}">${label}</at>`;
}

/**
 * Put mentions that were not written inline at the start of the body. In a
 * post the body may open with a block (list, code, quote); the mentions then
 * get their own paragraph so the block still parses.
 */
export function prependMentions(body: string, tags: string[], tier: 'text' | 'post'): string {
  if (tags.length === 0) return body;
  const lead = tags.join(' ');
  const rest = body.replace(/^\s+/, '');
  if (!rest) return lead;
  if (tier === 'post') {
    const first = parser.parse(rest, {})[0];
    if (first && first.type !== 'paragraph_open') return `${lead}\n\n${rest}`;
  }
  return `${lead} ${rest}`;
}

export function buildPostMessageContent(markdown: string): string {
  return JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'md', text: markdown }]] } });
}

/** Resolve `--images` placeholders to `![](img_key)`; unreferenced images
 * follow as their own paragraphs, as on a card. */
export function resolvePostImages(markdown: string, imageKeys: string[]): string {
  if (imageKeys.length === 0) return markdown;
  const used = new Set<number>();
  let out = markdown.replace(/!\[([^\]]*)\]\(img:(\d+)\)/g, (full, alt: string, idx: string) => {
    const key = imageKeys[Number(idx)];
    if (!key) return full;
    used.add(Number(idx));
    return `![${alt}](${key})`;
  });
  const trailing = imageKeys.filter((_, i) => !used.has(i)).map(key => `![](${key})`).join('\n\n');
  if (trailing) out = out.trim() ? `${out}\n\n${trailing}` : trailing;
  return out;
}

/** The chat's own setting wins over the bot's; the default is `card`. */
export function sendFormatFor(
  bot: { sendFormat?: SendFormat; chatSendFormat?: Record<string, SendFormat> } | undefined,
  chatId: string | undefined,
): SendFormat {
  const perChat = chatId ? parseSendFormat(bot?.chatSendFormat?.[chatId]) : undefined;
  return perChat ?? parseSendFormat(bot?.sendFormat) ?? 'card';
}

export function parseSendFormat(value: unknown): SendFormat | undefined {
  return value === 'card' || value === 'auto' ? value : undefined;
}

export function parseSendFormatFlag(value: string | undefined): SendFormatFlag | undefined {
  return (SEND_FORMAT_FLAG_VALUES as readonly string[]).includes(value ?? '') ? value as SendFormatFlag : undefined;
}
