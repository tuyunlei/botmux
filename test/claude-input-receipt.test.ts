import { describe, expect, it } from 'vitest';
import { observeClaudeInputReceipt } from '../src/services/claude-input-receipt.js';
import { fingerprintPromptText, type TranscriptEvent } from '../src/services/claude-transcript.js';

const prompt = 'Use the latest clarification.';
const fingerprint = fingerprintPromptText(prompt);

function fold(text: string, peer = false): TranscriptEvent {
  return {
    type: 'attachment',
    attachment: {
      type: 'queued_command', prompt: text,
      ...(peer ? { origin: { kind: 'peer' }, isMeta: true } : {}),
    },
    renderedRole: 'system',
  } as TranscriptEvent;
}

describe('Claude input receipts', () => {
  it('separates native queue acceptance from model consumption', () => {
    const held = observeClaudeInputReceipt('unseen', fingerprint, 'terminal', [
      { type: 'queue-operation', operation: 'enqueue', content: prompt },
      { type: 'queue-operation', operation: 'remove', content: prompt },
    ] as TranscriptEvent[]);
    expect(held).toBe('held');
    expect(observeClaudeInputReceipt(held, fingerprint, 'terminal', [fold(prompt)])).toBe('consumed');
  });

  it('does not promote unrelated, partial or peer events to terminal consumption', () => {
    expect(observeClaudeInputReceipt('unseen', fingerprint, 'terminal', [
      fold(prompt + ' Extra text.'), fold(prompt, true),
    ])).toBe('unseen');
    expect(observeClaudeInputReceipt('unseen', fingerprint, 'inbox', [fold(prompt)])).toBe('unseen');
    expect(observeClaudeInputReceipt('unseen', fingerprint, 'inbox', [fold(prompt, true)])).toBe('consumed');
  });
});
