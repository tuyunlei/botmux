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
