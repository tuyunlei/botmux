import { codeSpanRanges } from '../../utils/markdown-code.js';
import { cardMarkdownTexts } from './inline-mentions.js';
import { imMentionTag } from './send-format.js';

const atTag = /<at\b([^>]*?)(?:\/>|>((?:(?!<at\b)[\s\S])*?)<\/at\s*>)/gi;

function atId(attributes: string): string | undefined {
  const match = attributes.match(/(?:^|\s)(?:id|user_id)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function mapAtTags(text: string, markdown: boolean, visit: (id: string, label: string, tag: string) => string): string {
  const code = markdown ? codeSpanRanges(text) : [];
  return text.replace(atTag, (tag, attributes: string, label: string | undefined, offset: number) => {
    const id = atId(attributes);
    if (!id || code.some(([start, end]) => offset >= start && offset < end)) return tag;
    return visit(id, label ?? '', tag);
  });
}

/** Convert the card spelling accepted in send bodies to Feishu text/post syntax. */
export function renderBodyMentionsForIm(text: string, names: ReadonlyMap<string, string>) {
  const usedIds = new Set<string>();
  const rendered = mapAtTags(text, true, (id, label) => {
    usedIds.add(id);
    return imMentionTag(id, label || names.get(id));
  });
  return { text: rendered, usedIds };
}

/** Read the mention-bearing fields of the serialized primary message. */
export function mentionsInSendPayload(content: string, msgType: string): Map<string, string> {
  const mentions = new Map<string, string>();
  const add = (id: string, label: string) => {
    if (!mentions.get(id)) mentions.set(id, label);
  };
  const collect = (text: string, markdown: boolean) => {
    mapAtTags(text, markdown, (id, label, tag) => { add(id, label); return tag; });
  };
  if (msgType === 'text') collect(content, false);
  if (msgType === 'interactive') {
    for (const markdown of cardMarkdownTexts(JSON.parse(content))) collect(markdown, true);
  }
  if (msgType === 'post') {
    const post = JSON.parse(content) as Record<string, { content?: Array<Array<{ tag: string; text?: string; user_id?: string; user_name?: string }>> }>;
    for (const locale of Object.values(post)) {
      for (const row of locale.content ?? []) {
        for (const element of row) {
          if (element.tag === 'at' && element.user_id) add(element.user_id, element.user_name ?? '');
          if (element.tag === 'md' && element.text) collect(element.text, true);
        }
      }
    }
  }
  return mentions;
}

export class MissingSendMentionsError extends Error {}
