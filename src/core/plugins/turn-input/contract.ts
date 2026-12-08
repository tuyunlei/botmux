/**
 * Turn input: the one hook through which plugins shape what a turn's CLI
 * receives. Before a turn is written, the host asks each granted plugin with a
 * structured request and gets back sections to add and, with the separate
 * `turn.input.externalize` capability, which of the turn's own segments to
 * move into host-owned files.
 */
import { PLUGIN_CARD_ACTION_TIMEOUT_MS } from '../card-actions/protocol.js';
import { PLUGIN_COMMAND_TIMEOUT_MS } from '../commands/protocol.js';

export const TURN_INPUT_ENDPOINT = '/botmux/turn-input/v1';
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
/** The worker's safety net for a lost host reply: twice the longest provider
 * deadline the host allows, so even then a turn is never held longer. */
export const TURN_INPUT_WAIT_MS = 2 * TURN_INPUT_MAX_TIMEOUT_MS;

export interface TurnInputContribution {
  schemaVersion: 1;
  endpoint: typeof TURN_INPUT_ENDPOINT;
  /** The provider's own answer deadline (1 ms to TURN_INPUT_MAX_TIMEOUT_MS). */
  timeoutMs?: number;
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
  replacements: Array<{ original: string; replacement: string; feishuSourceMessageIds?: string[] }>;
}

export const EMPTY_TURN_INPUT: TurnInputResult = { context: '', replacements: [] };

export function readTurnInputContribution(raw: unknown): TurnInputContribution | undefined {
  if (raw === undefined) return;
  const value = raw as Partial<TurnInputContribution> | null;
  if (value?.schemaVersion !== 1 || value.endpoint !== TURN_INPUT_ENDPOINT
    || (value.timeoutMs !== undefined && (!Number.isSafeInteger(value.timeoutMs)
      || value.timeoutMs < 1 || value.timeoutMs > TURN_INPUT_MAX_TIMEOUT_MS))) {
    throw new Error('invalid_plugin_turn_input');
  }
  return { schemaVersion: 1, endpoint: TURN_INPUT_ENDPOINT, ...(value.timeoutMs ? { timeoutMs: value.timeoutMs } : {}) };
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

/** Rendered text is XML-escaped before it is frozen. Source attributes are
 * host-validated identifiers, so only complete section records are removed. */
export function redactRecalledTurnInput(
  input: TurnInputResult, isRecalled: (messageId: string) => boolean, hasRecalls: () => boolean,
): TurnInputResult {
  const sourceIds = (text: string) => [...text.matchAll(/(?:^|\n)(om_[a-zA-Z0-9_-]+):/g)]
    .map(match => match[1]!);
  const context = input.context.includes('<section')
    ? input.context.replace(/<section\b([^>]*)>([\s\S]*?)<\/section>/g, (section, attrs: string, body: string) => {
        const sources = /\bfeishu_sources="([^"]+)"/.exec(attrs)?.[1] ?? /\bsources="([^"]+)"/.exec(attrs)?.[1];
        if (/\bfeishu_recall="true"/.test(attrs)) return '';
        if (sources) return sources.split(' ').some(isRecalled) ? '' : section;
        if (!/provider="group-router-events"/.test(attrs)) return section;
        const legacy = sourceIds(body);
        return (legacy.length ? legacy.some(isRecalled) : hasRecalls()) ? '' : section;
      })
    : sourceIds(input.context).some(isRecalled) ? '' : input.context;
  const replacements = input.replacements.map(entry => {
    const known = entry.feishuSourceMessageIds;
    if (known ? known.some(isRecalled) : entry.original.includes('<shared_group_context') && hasRecalls()) {
      return { ...entry, replacement: '<omitted reason="feishu_recall"/>' };
    }
    return entry;
  });
  return { context, replacements };
}

export function turnInputFeishuSources(input: TurnInputResult): { sources: string[]; recalls: string[] } {
  const recalls = new Set<string>();
  const sources = new Set(input.replacements.flatMap(entry => entry.feishuSourceMessageIds ?? []));
  for (const [, attrs] of input.context.matchAll(/<section\b([^>]*)>/g)) {
    const target = /\bfeishu_recall="true"/.test(attrs!) ? recalls : sources;
    for (const id of /\bfeishu_sources="([^"]+)"/.exec(attrs!)?.[1]?.split(' ') ?? []) target.add(id);
  }
  return { sources: [...sources], recalls: [...recalls] };
}
