import { readGroupContextDeliveryBinding, readPreparedGroupContext } from '../../../services/group-context-delivery-store.js';
import { rewriteCodexContext, stripAttachmentReferences } from '../../../services/group-context-prompt.js';
import type { CodexAppTurnInput } from '../../../types.js';
import { withCodexAppContext } from '../../../utils/codex-app-context.js';
import { replaceExactlyOnce, type TurnInputResult } from './contract.js';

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
export function redactGroupHistory(text: string, recalled: readonly string[], files: readonly string[] = []): string {
  if (!recalled.length) return text;
  const visible = text.replace(/<shared_group_context\b[^>]*>[\s\S]*?<\/shared_group_context>/g,
    group => group.replace(/<message\b([^>]*)>[\s\S]*?<\/message>/g, (message, attrs: string) => {
      const id = /\bmessage_id="([^"]+)"/.exec(attrs)?.[1];
      return id && recalled.includes(id) ? '' : message;
    }));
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

export function redactStructuredGroupHistory(input: CodexAppTurnInput | undefined, recalled: readonly string[], files: readonly string[] = []) {
  if (!input || !recalled.length) return input;
  const additionalContext = { ...input.additionalContext };
  rewriteCodexContext(additionalContext, 'botmux_group_history', value => redactGroupHistory(value, recalled));
  if (files.length) rewriteCodexContext(additionalContext, 'botmux_attachments', value => stripAttachmentReferences(value, files));
  return { ...input, text: redactGroupHistory(input.text, recalled, files), additionalContext,
    ...(input.localImages ? { localImages: input.localImages.filter(image => !files.includes(image.path)) } : {}),
  };
}
