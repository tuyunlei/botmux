import { readGroupContextDeliveryBinding, readPreparedGroupContext } from '../../../services/group-context-delivery-store.js';
import { invalidateTurnInputFile, renderTurnInputFileReference, writeTurnInputFile } from './files.js';
import type { TurnHookIdentity } from './store.js';
import { emptyFeishuPacket, feishuFragmentSources, redactFeishuInputFragments } from '../../../services/feishu-input-fragments.js';
import { rewriteCodexContext, stripAttachmentReferences } from '../../../services/group-context-prompt.js';
import type { CodexAppTurnInput } from '../../../types.js';
import { withCodexAppContext } from '../../../utils/codex-app-context.js';
import { LarkTurnRecall } from '../../../services/lark-turn-recall.js';
import { proposalIdFromTurnId } from '../events/proposal-contract.js';
import { redactRecalledTurnInput, turnInputFeishuSources, replaceExactlyOnce, retainGroupHistory, type TurnInputResult } from './contract.js';

/** Recheck the frozen plugin result at each attempt, including packet
 * sources missing from pre-upgrade snapshots. */
export function refreshTurnInput(dataDir: string, turn: TurnHookIdentity, chatId: string, input: TurnInputResult): TurnInputResult {
  const ids = new Set(turnInputFeishuSources(input).sources);
  for (const entry of input.replacements) {
    for (const id of feishuFragmentSources(entry.original)) ids.add(id);
  }
  const store = new LarkTurnRecall(dataDir, turn.appId);
  const { recalled, omitUnknown } = store.packetRecalls(chatId, [...ids]);
  const removed = new Set(recalled);
  return redactRecalledTurnInput(input,
    id => ids.has(id) ? removed.has(id) : store.isRecalled(chatId, id),
    () => omitUnknown,
    reference => invalidateTurnInputFile(dataDir, turn, reference),
    text => renderTurnInputFileReference('message', writeTurnInputFile(dataDir, turn, 'message', text)));
}

/** Reassemble chunked values before inspecting packet boundaries. */
export function structuredFeishuMatches(input: CodexAppTurnInput, matches: (text: string) => boolean): boolean {
  if (matches(input.text)) return true;
  for (const key of ['botmux_application_context', 'botmux_message_context']) {
    let found = false;
    rewriteCodexContext(input.additionalContext ?? {}, key, value => { found = matches(value); return undefined; });
    if (found) return true;
  }
  return false;
}

export function proposalInputFailure(turnId: string | undefined, withdrawn: readonly string[], text: string,
  structured?: CodexAppTurnInput): 'lark_message_recalled' | 'filtered_empty' | undefined {
  if (!proposalIdFromTurnId(turnId)) return;
  if (withdrawn.length) return 'lark_message_recalled';
  if (emptyFeishuPacket(text) || (structured && structuredFeishuMatches(structured, emptyFeishuPacket))) return 'filtered_empty';
}

/** Structured (Codex App) input: replacements apply to the message text and
 * the context block travels as an untrusted sidecar instead of a prefix. */
export function applyTurnInputToStructured(
  input: CodexAppTurnInput | undefined, result: TurnInputResult,
): CodexAppTurnInput | undefined {
  if (!input) return input;
  let text = input.text;
  for (const { original, replacement } of result.replacements) text = replaceExactlyOnce(text, original, replacement) ?? text;
  const replaced = text === input.text ? input : { ...input, text };
  return result.context ? withCodexAppContext(replaced, 'botmux_plugin_context', result.context, 'untrusted') : replaced;
}

/** Both representations use the same parser for the host-rendered history.
 * A history entry owns the text, quotes and file references inside its block. */
export function redactGroupHistory(text: string, recalled: readonly string[], files: readonly string[] = [], omitUnknown = false): string {
  const fragments = redactFeishuInputFragments(text, recalled, omitUnknown);
  if (!recalled.length && !omitUnknown) return fragments;
  const visible = retainGroupHistory(fragments, id => recalled.includes(id), omitUnknown);
  return files.length ? stripAttachmentReferences(visible, files) : visible;
}

export function recalledGroupHistoryFiles(
  cfg: { larkAppId?: string; chatId?: string; sessionId: string }, turnId: string, recalled: readonly string[],
): string[] {
  if (!recalled.length || !cfg.larkAppId || !cfg.chatId) return [];
  const { larkAppId: appId, chatId } = cfg;
  const binding = readGroupContextDeliveryBinding(appId, chatId, turnId);
  if (binding?.sessionId !== cfg.sessionId) return [];
  const frozen = readPreparedGroupContext(appId, chatId, turnId, undefined, binding.epoch);
  const attachments = frozen?.dispatch?.attachments ?? frozen?.attachments ?? [];
  if (!frozen?.sources?.length) return attachments.map(file => file.path);
  const retained = new Set(frozen.sources
    .filter(source => !recalled.includes(/message_id="([^"]+)"/.exec(source.text)?.[1] ?? ''))
    .flatMap(source => source.resourceKeys ?? []));
  return attachments.filter(file => !file.resourceKey || !retained.has(file.resourceKey)).map(file => file.path);
}

export function redactStructuredGroupHistory(input: CodexAppTurnInput | undefined, recalled: readonly string[], files: readonly string[] = [], omitUnknown = false) {
  if (!input || (!recalled.length && !omitUnknown)) return input;
  const additionalContext = { ...input.additionalContext };
  for (const key of ['botmux_group_history', 'botmux_application_context', 'botmux_message_context']) {
    rewriteCodexContext(additionalContext, key, value => redactGroupHistory(value, recalled, [], omitUnknown));
  }
  if (files.length) rewriteCodexContext(additionalContext, 'botmux_attachments', value => stripAttachmentReferences(value, files));
  return { ...input, text: redactGroupHistory(input.text, recalled, files, omitUnknown), additionalContext,
    ...(input.localImages ? { localImages: input.localImages.filter(image => !files.includes(image.path)) } : {}),
  };
}
