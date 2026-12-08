import {
  extractClaudeInboxPrompt,
  extractTurnStartText,
  fingerprintPromptText,
  isMeaningfulQueuedCommand,
  isMeaningfulUserEvent,
  isMidTurnAbsorbedQueuedCommand,
  type TranscriptEvent,
} from './claude-transcript.js';

export type ClaudeInputReceipt = 'unseen' | 'held' | 'consumed';

/** Only the owned transcript, from the physical write's byte cursor, may be
 * passed here. An enqueue is evidence against retry, never model consumption. */
export function observeClaudeInputReceipt(
  receipt: ClaudeInputReceipt,
  fingerprint: string,
  transport: 'terminal' | 'inbox',
  events: readonly TranscriptEvent[],
): ClaudeInputReceipt {
  if (receipt === 'consumed') return receipt;
  for (const event of events) {
    if (event.isSidechain) continue;
    if (event.type === 'queue-operation' && event.operation === 'enqueue') {
      if (typeof event.content === 'string' && fingerprintPromptText(event.content) === fingerprint) {
        receipt = 'held';
      }
      continue;
    }
    const prompt = transport === 'inbox' ? extractClaudeInboxPrompt(event)
      : isMeaningfulUserEvent(event) || isMeaningfulQueuedCommand(event) || isMidTurnAbsorbedQueuedCommand(event)
        ? extractTurnStartText(event)
        : undefined;
    if (prompt && fingerprintPromptText(prompt) === fingerprint) return 'consumed';
  }
  return receipt;
}
