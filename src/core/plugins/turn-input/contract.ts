/**
 * Turn input: the one hook through which plugins shape what a turn's CLI
 * receives. Before a turn is written, the host asks each granted plugin with a
 * structured request and gets back sections to add and, with the separate
 * `turn.input.externalize` capability, which of the turn's own segments to
 * move into host-owned files.
 */
import { emptyFeishuPacket, feishuFragmentSources, redactFeishuInputFragments } from '../../../services/feishu-input-fragments.js';
import { PLUGIN_CARD_ACTION_TIMEOUT_MS } from '../card-actions/protocol.js';
import { PLUGIN_COMMAND_TIMEOUT_MS } from '../commands/protocol.js';

export const TURN_INPUT_ENDPOINT = '/botmux/turn-input/v1';
export const TURN_INPUT_PROGRESS_TYPE = 'application/x-botmux-turn-input-progress+ndjson';
export const TURN_INPUT_PROGRESS_IDLE_MS = 8_000;
/** Bytes of plugin sections added to one turn, all providers together. */
export const TURN_INPUT_BUDGET = 8192;
export const TURN_INPUT_UNAVAILABLE = '<plugin_context trust="untrusted"><omitted reason="unavailable"/></plugin_context>';

/**
 * How long the host waits for one provider. The plugin owns its latency and
 * declares it (`turnInput.timeoutMs`); without a declaration the host uses
 * upstream's bound for a plugin command request, and no declaration may
 * exceed upstream's longest host→plugin request bound (card actions). A
 * provider that does not answer in time, or fails, never blocks or fails the
 * turn: the turn proceeds without its sections, marked unavailable, and the
 * host logs it.
 */
export const TURN_INPUT_DEFAULT_TIMEOUT_MS = PLUGIN_COMMAND_TIMEOUT_MS;
export const TURN_INPUT_MAX_TIMEOUT_MS = PLUGIN_CARD_ACTION_TIMEOUT_MS;

export interface TurnInputContribution {
  schemaVersion: 1;
  endpoint: typeof TURN_INPUT_ENDPOINT;
  /** The provider's own answer deadline (1 ms to TURN_INPUT_MAX_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Wait while the provider emits progress frames, without a work deadline. */
  waitForResponse?: true;
}

/** A part of the turn's own input the host can move into a file. */
export type TurnInputSegmentKind = 'message' | 'group_history';

export interface TurnInputSegmentV1 {
  id: string;
  kind: TurnInputSegmentKind;
  /** UTF-8 bytes of the segment as the CLI would receive it inline. */
  bytes: number;
  lines: number;
}

export interface TurnInputRequestV1 {
  schemaVersion: 1;
  appId: string;
  chatId: string;
  scope: 'chat' | 'thread';
  rootMessageId?: string;
  turnId: string;
  sessionId?: string;
  routeRevision?: number;
  recipientTopicId?: string;
  dispatchAttempt?: number;
  /** The speaker's message, cut to 2,048 characters. */
  query: string;
  sourceMessageIds: string[];
  /** A dedicated host event tells the original recipient about these recalls. */
  hostRecallMessageIds?: string[];
  /** Messages the turn already carries as group history. */
  nativeMessageIds: string[];
  resources?: Array<{ handle: string; messageId: string; type: string }>;
  /** Present only to plugins granted `turn.input.externalize`. */
  segments?: TurnInputSegmentV1[];
  /** How the turn reaches the CLI: the bytes to write, the adapter's estimate
   * of how long typing them takes, and its declared (or configured) budget for
   * that time. Absent estimate or budget: the transport has no typing cost
   * model, and segments are not offered. `files`: the session can read
   * host-owned files. */
  transport?: { writeBytes: number; estimatedInputMs?: number; inlineBudgetMs?: number; files: boolean };
  maxBytes: number;
}

export interface TurnInputSectionV1 {
  label: string;
  text: string;
  messageIds?: string[];
  feishuSourceMessageIds?: string[];
  feishuRecall?: boolean;
  resourceHandles?: string[];
}

export interface TurnInputResponseV1 {
  schemaVersion: 1;
  sections?: TurnInputSectionV1[];
  /** Segment IDs from the request to move into files. */
  externalize?: string[];
}

/** What the host hands the worker: one context block to put before the turn
 * and exact, once-only text replacements for externalized segments. */
export interface TurnInputResult {
  context: string;
  /** Trusted source notices survive clipping of the optional context. */
  feishuRecallMessageIds?: string[];
  replacements: Array<{ original: string; replacement: string; feishuSourceMessageIds?: string[] }>;
}

export const EMPTY_TURN_INPUT: TurnInputResult = { context: '', replacements: [] };

export function readTurnInputContribution(raw: unknown): TurnInputContribution | undefined {
  if (raw === undefined) return;
  const value = raw as Partial<TurnInputContribution> | null;
  if (value?.schemaVersion !== 1 || value.endpoint !== TURN_INPUT_ENDPOINT
    || (value.waitForResponse !== undefined && value.waitForResponse !== true)
    || (value.timeoutMs !== undefined && (!Number.isSafeInteger(value.timeoutMs)
      || value.timeoutMs < 1 || value.timeoutMs > TURN_INPUT_MAX_TIMEOUT_MS))) {
    throw new Error('invalid_plugin_turn_input');
  }
  return { schemaVersion: 1, endpoint: TURN_INPUT_ENDPOINT,
    ...(value.waitForResponse ? { waitForResponse: true } : {}),
    ...(value.timeoutMs ? { timeoutMs: value.timeoutMs } : {}) };
}

/** Called only on the host's persisted dispatch body. Handles refer to
 * resources already authorized for that turn and never expose local paths. */
export function turnInputResourceHandles(body: string): NonNullable<TurnInputRequestV1['resources']> {
  return [...body.matchAll(/<resource source_message_id="([A-Za-z0-9_-]{1,128})" type="([a-z_-]{1,32})" key="[^"]+"/g)]
    .slice(0, 32).map((match, index) => ({
      handle: `resource-${index + 1}`, messageId: match[1]!, type: match[2]!,
    }));
}

export function parseTurnInputResult(raw: string | undefined): TurnInputResult | undefined {
  if (raw === undefined) return;
  try {
    const value = JSON.parse(raw) as TurnInputResult;
    if (typeof value?.context === 'string' && Array.isArray(value.replacements)
      && value.replacements.every(entry => typeof entry?.original === 'string' && typeof entry.replacement === 'string')) {
      return value;
    }
  } catch { /* a legacy plain-text snapshot */ }
  return { context: raw, replacements: [] };
}

/** Replace `original` only where it occurs exactly once; otherwise leave the
 * text inline. The same rule the group-context dispatch uses. */
export function replaceExactlyOnce(text: string, original: string, replacement: string): string | undefined {
  if (!original) return;
  const at = text.indexOf(original);
  if (at < 0 || text.indexOf(original, at + 1) >= 0) return;
  return text.slice(0, at) + replacement + text.slice(at + original.length);
}

/** Apply a turn-input result to text the worker is about to write. */
export function applyTurnInput(text: string, input: TurnInputResult): string {
  let out = text;
  for (const { original, replacement } of input.replacements) {
    out = replaceExactlyOnce(out, original, replacement) ?? out;
  }
  if (!input.context || out.startsWith(input.context + '\n\n')) return out;
  return `${input.context}\n\n${out}`;
}

/** The history renderer escapes content, so only complete host-owned elements
 * can match this projection. Both input formats use the same projection. */
export function retainGroupHistory(text: string, isRecalled: (messageId: string) => boolean, omitUnknown = false): string {
  return text.replace(/(<shared_group_context\b[^>]*>)([\s\S]*?)(<\/shared_group_context>)/g,
    (_group, opening: string, body: string, closing: string) => {
      const children = /<message\b([^>]*)>[\s\S]*?<\/message>|<policy>[^<]*<\/policy>|<gap\b[^>]*\/>|\s+/g;
      const retain = (part: string, attrs?: string) => {
        if (attrs === undefined) return part;
        const id = /\bmessage_id="([^"]+)"/.exec(attrs)?.[1];
        return (id ? isRecalled(id) : omitUnknown) ? '' : part;
      };
      return opening + (omitUnknown ? [...body.matchAll(children)].map(part => retain(part[0], part[1])).join('')
        : body.replace(children, retain)) + closing;
    });
}

/** Rendered text is XML-escaped before it is frozen. Source attributes are
 * host-validated identifiers, so only complete section records are removed. */
export function redactRecalledTurnInput(
  input: TurnInputResult, isRecalled: (messageId: string) => boolean, hasRecalls: () => boolean,
  invalidateFile?: (reference: string) => void,
  refreshMessage?: (text: string) => string,
): TurnInputResult {
  const legacyReactionSources = (text: string): string[] | undefined => {
    const lines = text.split('\n');
    const ids = lines.map(line => /^(om_[a-zA-Z0-9_-]+): .+ on .+'s 「.*」$/.exec(line)?.[1]);
    return ids.every((id): id is string => id !== undefined) ? ids : undefined;
  };
  const omitLegacy = (body: string) => {
    const sources = legacyReactionSources(body);
    return sources ? sources.some(isRecalled) : hasRecalls();
  };
  const wrapper = /^(<plugin_context\b[^>]*>)([\s\S]*)(<\/plugin_context>)$/.exec(input.context);
  const sections = /<section\b([^>]*)>([\s\S]*?)<\/section>|<omitted\b[^>]*\/>/g;
  const context = wrapper
    ? wrapper[1] + (hasRecalls()
      ? [...wrapper[2]!.matchAll(sections)].map(section => section[0]).join('')
      : wrapper[2]!).replace(sections, (section, attrs: string | undefined, body: string) => {
        if (attrs === undefined) return section;
        const sources = /\bfeishu_sources="([^"]+)"/.exec(attrs)?.[1] ?? /\bsources="([^"]+)"/.exec(attrs)?.[1];
        if (/\bfeishu_recall="true"/.test(attrs)) return '';
        if (sources) {
          const legacyQuote = /provider="group-router-events"/.test(attrs) && /\(replying to /.test(body);
          return sources.split(' ').some(isRecalled) || (legacyQuote && hasRecalls()) ? '' : section;
        }
        if (!/provider="group-router-events"/.test(attrs)) return section;
        return omitLegacy(body) ? '' : section;
      }) + wrapper[3]
    : input.context && input.context !== TURN_INPUT_UNAVAILABLE && omitLegacy(input.context) ? '' : input.context;
  const replacements = input.replacements.map(entry => {
    // Also handle pre-upgrade frozen files without provenance. Recompute
    // from the inline original, never from the old file or its reference.
    if (entry.original.includes('<botmux_feishu_input>') && (entry.replacement.startsWith('<botmux_input_file kind="message"')
      || entry.replacement.includes('<botmux_feishu_input>'))) {
      const removed = feishuFragmentSources(entry.original).filter(isRecalled);
      const safe = redactFeishuInputFragments(entry.original, removed, hasRecalls());
      if (safe === entry.original && !refreshMessage) return entry;
      if (!emptyFeishuPacket(safe) && refreshMessage) {
        try { return { ...entry, replacement: refreshMessage(safe) }; }
        catch { /* Keep the filtered message inline. */ }
      }
      invalidateFile?.(entry.replacement);
      return { ...entry, replacement: safe };
    }
    const known = entry.feishuSourceMessageIds;
    const history = entry.original.startsWith('<shared_group_context');
    if (history && (hasRecalls() || known?.some(isRecalled))) {
      const retained = retainGroupHistory(entry.original, isRecalled, hasRecalls());
      if (retained !== entry.original) {
        invalidateFile?.(entry.replacement);
        return { ...entry, replacement: retained };
      }
      if (known?.some(isRecalled) || !known) {
        invalidateFile?.(entry.replacement);
        return { ...entry, replacement: '<omitted reason="feishu_recall"/>' };
      }
    } else if (known?.some(isRecalled)) {
      invalidateFile?.(entry.replacement);
      return { ...entry, replacement: '<omitted reason="feishu_recall"/>' };
    }
    return entry;
  });
  return { context, replacements };
}

export function turnInputFeishuSources(input: TurnInputResult): { sources: string[]; recalls: string[] } {
  const recalls = new Set(input.feishuRecallMessageIds ?? []);
  const sources = new Set(input.replacements.flatMap(entry => entry.feishuSourceMessageIds ?? []));
  for (const [, attrs] of input.context.matchAll(/<section\b([^>]*)>/g)) {
    const target = /\bfeishu_recall="true"/.test(attrs!) ? recalls : sources;
    for (const id of /\bfeishu_sources="([^"]+)"/.exec(attrs!)?.[1]?.split(' ') ?? []) target.add(id);
  }
  return { sources: [...sources], recalls: [...recalls] };
}
