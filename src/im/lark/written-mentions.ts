/**
 * `@名字` written in a `botmux send` body → the chat member it names.
 *
 * An `@` the author wrote is explicit intent, so it becomes a real mention
 * without any flag: `--mention` / `--no-mention` keep deciding only whom
 * BotMux *adds*. This module is the pure half: given the body and a directory
 * of the destination chat's members (people and bots, each with every name
 * they go by), it decides which written names resolve and reports the rest.
 * Rendering stays with `applyInlineMentions`, which uses the same pattern and
 * protected ranges, so what is reported here is exactly what gets rewritten.
 *
 * Rules:
 *   - a name matches exactly (case-insensitive for Latin), longest first, with
 *     the boundaries of `mentionNamePattern` (CJK and Latin aware; punctuation
 *     after a name ends it);
 *   - `@` inside code spans, fenced code, URLs, email addresses and existing
 *     `<at>` tags is never a mention;
 *   - a name two different members go by is ambiguous and stays plain text,
 *     unless the sender named one of them with `--mention`, which wins;
 *   - every `@token` left plain is reported, with why.
 */
import { mentionNamePattern, mentionProtectedRanges, rangeTouches, type NamedMention } from './inline-mentions.js';

export interface MentionDirectoryEntry {
  openId: string;
  /** Display name plus any alias / nickname / English name the member goes by. */
  names: Array<string | undefined | null>;
  kind?: 'user' | 'bot';
}

export type UnresolvedMentionReason =
  /** No member of the chat goes by this name. */
  | 'unknown'
  /** Several members go by this name; `candidates` lists their open_ids. */
  | 'ambiguous'
  /** A member's name runs straight into the following text (`@张三看一下`);
   *  put a space or punctuation after it. `candidates` holds the name. */
  | 'needs_separator'
  /** The chat's members could not be read, so the name could not be checked. */
  | 'unavailable';

export interface UnresolvedMention {
  /** The text after `@`, as written (up to whitespace or punctuation). */
  name: string;
  reason: UnresolvedMentionReason;
  candidates?: string[];
}

export interface WrittenMentionResolution {
  /** Names resolved from the directory, ready for `applyInlineMentions`. */
  mentions: NamedMention[];
  unresolved: UnresolvedMention[];
}

/** What may follow `@` as a reported token: up to whitespace or punctuation. */
const TOKEN = /^[^\s@<>()[\]{}"'`*~|\\,，。！？、；：:;!?…（）【】「」『』《》]+/u;
const MAX_TOKEN = 40;

/** `@` positions that could be a mention: not after an ASCII word char, not protected. */
export function writtenMentionTokens(text: string): Array<{ index: number; token: string }> {
  if (!text.includes('@')) return [];
  const protectedRanges = mentionProtectedRanges(text);
  const out: Array<{ index: number; token: string }> = [];
  for (const m of text.matchAll(/(?<![A-Za-z0-9_])@/g)) {
    const token = TOKEN.exec(text.slice(m.index + 1))?.[0];
    if (!token) continue;
    // A trailing `.`-run is sentence punctuation, not part of a name.
    const trimmed = token.replace(/\.+$/, '');
    if (!trimmed || rangeTouches(protectedRanges, m.index, m.index + 1 + trimmed.length)) continue;
    out.push({ index: m.index, token: trimmed.slice(0, MAX_TOKEN) });
  }
  return out;
}

export function hasWrittenMentionTokens(texts: readonly string[]): boolean {
  return texts.some(text => writtenMentionTokens(text).length > 0);
}

export function resolveWrittenMentions(input: {
  texts: readonly string[];
  directory: readonly MentionDirectoryEntry[];
  /** `--mention` / `--mention-back` recipients with their names; their names win. */
  explicit?: readonly NamedMention[];
  /** Names never reported (the sending bot's own names). */
  ignoreNames?: Iterable<string>;
  /** The member list could not be read: unknown names are reported as `unavailable`. */
  membersUnavailable?: boolean;
}): WrittenMentionResolution {
  const explicit = (input.explicit ?? []).filter(m => m.name?.trim());
  const explicitNames = new Set(explicit.map(m => m.name.trim().toLowerCase()));
  const ignore = new Set([...(input.ignoreNames ?? [])].map(name => name.trim().toLowerCase()).filter(Boolean));

  // lowercased name → the name as the member wrote it, and every open_id using it
  const byName = new Map<string, { name: string; ids: Set<string> }>();
  for (const entry of input.directory) {
    if (!entry.openId) continue;
    for (const raw of entry.names) {
      const name = raw?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (explicitNames.has(key) || ignore.has(key)) continue;
      const slot = byName.get(key) ?? { name, ids: new Set<string>() };
      slot.ids.add(entry.openId);
      byName.set(key, slot);
    }
  }
  const unique: NamedMention[] = [];
  const ambiguous = new Map<string, string[]>();
  for (const [key, slot] of byName) {
    if (slot.ids.size === 1) unique.push({ open_id: [...slot.ids][0], name: slot.name });
    else ambiguous.set(key, [...slot.ids]);
  }

  const resolvable = [...explicit, ...unique];
  const resolvePattern = mentionNamePattern(resolvable.map(m => m.name));
  const ambiguousPattern = mentionNamePattern([...ambiguous.keys()]);
  const uniqueByKey = new Map(unique.map(m => [m.name.toLowerCase(), m] as const));
  const knownNames = [...resolvable.map(m => m.name), ...[...ambiguous.keys()]];

  const used = new Map<string, NamedMention>();
  const unresolved = new Map<string, UnresolvedMention>();
  for (const text of input.texts) {
    const tokens = writtenMentionTokens(text);
    if (tokens.length === 0) continue;
    const protectedRanges = mentionProtectedRanges(text);
    const resolvedAt = new Set<number>();
    if (resolvePattern) {
      for (const m of text.matchAll(resolvePattern)) {
        if (rangeTouches(protectedRanges, m.index, m.index + m[0].length)) continue;
        resolvedAt.add(m.index);
        const hit = uniqueByKey.get(m[0].slice(1).toLowerCase());
        if (hit) used.set(`${hit.open_id}\u0000${hit.name.toLowerCase()}`, hit);
      }
    }
    const ambiguousAt = new Map<number, string>();
    if (ambiguousPattern) {
      for (const m of text.matchAll(ambiguousPattern)) ambiguousAt.set(m.index, m[0].slice(1));
    }
    for (const { index, token } of tokens) {
      if (resolvedAt.has(index)) continue;
      const lower = token.toLowerCase();
      if ([...ignore].some(name => lower.startsWith(name))) continue;
      const ambiguousName = ambiguousAt.get(index);
      let entry: UnresolvedMention;
      if (ambiguousName) {
        entry = { name: ambiguousName, reason: 'ambiguous', candidates: ambiguous.get(ambiguousName.toLowerCase()) };
      } else {
        const prefix = knownNames
          .filter(name => lower.startsWith(name.toLowerCase()))
          .sort((a, b) => b.length - a.length)[0];
        entry = prefix
          ? { name: token, reason: 'needs_separator', candidates: [prefix] }
          : { name: token, reason: input.membersUnavailable ? 'unavailable' : 'unknown' };
      }
      unresolved.set(`${entry.reason}\u0000${entry.name.toLowerCase()}`, entry);
    }
  }
  return { mentions: [...used.values()], unresolved: [...unresolved.values()] };
}

/** True when some reported name could still resolve through more names (aliases). */
export function wantsMoreNames(unresolved: readonly UnresolvedMention[]): boolean {
  return unresolved.some(item => item.reason === 'unknown' || item.reason === 'needs_separator');
}
