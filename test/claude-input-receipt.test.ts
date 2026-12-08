import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeRawCommandFingerprint, claudeRawCommandWasRecorded, claudeSteerAttemptKey, claudeSteerJournalDirectory, finishClaudeSteerAttempt, inspectRetiredClaudeSteer, observeClaudeInputReceipt,
  persistClaudeSteerAttempt, readClaudeSteerAttempts, type ManagedClaudeSteerAttempt } from '../src/services/claude-input-receipt.js';
import { drainTranscript, fingerprintPromptText, jsonlContainsFingerprint, type TranscriptEvent } from '../src/services/claude-transcript.js';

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

  it('matches the full body of one native multiline terminal paste frame', () => {
    const text = '<message_location message_id="om_fixture" />\n<user_message>clarify</user_message>';
    const key = fingerprintPromptText(text);
    const recorded = `<pasted_content id="b8a1">\n${text}\n</pasted_content id="b8a1">`;
    const queue = { type: 'queue-operation', operation: 'enqueue', content: recorded } as TranscriptEvent;
    expect(observeClaudeInputReceipt('unseen', key, 'terminal', [queue])).toBe('held');
    expect(observeClaudeInputReceipt('held', key, 'terminal', [fold(recorded)])).toBe('consumed');
    const resumed = { type: 'user', message: { role: 'user', content: '\n\n' + recorded + '\n' } };
    expect(observeClaudeInputReceipt('unseen', key, 'terminal', [resumed])).toBe('consumed');
    expect(observeClaudeInputReceipt('held', key, 'terminal', [fold(recorded + '\nextra')])).toBe('held');
    expect(observeClaudeInputReceipt('held', key, 'terminal', [fold(recorded.replace('clarify', 'changed'))])).toBe('held');
    expect(observeClaudeInputReceipt('held', key, 'terminal', [fold(recorded.replace('/pasted_content id="b8a1"', '/pasted_content id="b8a2"'))])).toBe('held');
    expect(observeClaudeInputReceipt('unseen', key, 'inbox', [fold(recorded, true)])).toBe('unseen');
  });
});

it('confirms ordinary terminal writes through the same complete paste frame', () => {
  const home = mkdtempSync(join(tmpdir(), 'claude-recall-command-'));
  try {
    const path = join(home, 'session.jsonl');
    const content = 'actual input';
    const row = { type: 'user', message: { role: 'user',
      content: '\n\n<pasted_content id="83a5">\n' + content + '\n</pasted_content id="83a5">\n' } };
    writeFileSync(path, JSON.stringify(row) + '\n');
    expect(jsonlContainsFingerprint(path, content, {
      unwrapTerminalPaste: true, candidateMatcher: candidate => candidate === content,
    })).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe('Claude native slash command execution receipt', () => {
  it('requires a complete exact commandRun from the owned post-write window', () => {
    const home = mkdtempSync(join(tmpdir(), 'claude-raw-command-'));
    try {
      const nativeId = '11111111-2222-4333-8444-555555555555';
      const path = join(home, nativeId + '.jsonl');
      const run = { type: 'system', subtype: 'local_command', sessionId: nativeId,
        commandRun: { command: 'rename', args: 'fixture  title' } };
      const line = (row: object) => JSON.stringify(row) + '\n';
      writeFileSync(path, line(run));
      const stat = statSync(path);
      const file = `${stat.dev}:${stat.ino}`;
      const digest = claudeRawCommandFingerprint('/rename fixture  title');
      const confirmed = (identity = file) => claudeRawCommandWasRecorded(path, identity, stat.size, digest);
      appendFileSync(path, line({ ...run, commandRun: { command: 'rename', args: 'fixture title' } }));
      appendFileSync(path, line({ ...run, isSidechain: true }));
      appendFileSync(path, line({ ...run, sessionId: 'unrelated' }));
      appendFileSync(path, line({ type: 'custom-title', sessionId: nativeId, customTitle: 'fixture  title' }));
      appendFileSync(path, JSON.stringify(run));
      expect(confirmed()).toBe(false);
      appendFileSync(path, '\n');
      expect(confirmed()).toBe(true);
      expect(confirmed('0:0')).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('confirms a prompt command from its native user record', () => {
    const home = mkdtempSync(join(tmpdir(), 'claude-prompt-command-'));
    try {
      const nativeId = '11111111-2222-4333-8444-666666666666';
      const path = join(home, nativeId + '.jsonl');
      const line = (row: object) => JSON.stringify(row) + '\n';
      writeFileSync(path, line({ type: 'user', sessionId: nativeId, message: { role: 'user', content: 'earlier' } }));
      const stat = statSync(path);
      const file = `${stat.dev}:${stat.ino}`;
      const digest = claudeRawCommandFingerprint('/fixturecmd BM-ORDINARY');
      const confirmed = () => claudeRawCommandWasRecorded(path, file, stat.size, digest);
      const record = (args: string, extra: object = {}) => ({ type: 'user', sessionId: nativeId, ...extra, message: { role: 'user',
        content: `<command-message>fixturecmd</command-message>\n<command-name>/fixturecmd</command-name>\n<command-args>${args}</command-args>` } });
      appendFileSync(path, line(record('BM-OTHER')));
      appendFileSync(path, line(record('BM-ORDINARY', { isSidechain: true })));
      expect(confirmed()).toBe(false);
      appendFileSync(path, line({ ...record('BM-ORDINARY'), message: { role: 'user',
        content: [{ type: 'text', text: '<command-name>/fixturecmd</command-name>\n<command-args>BM-ORDINARY</command-args>' }] } }));
      expect(confirmed()).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('pending Claude steer journal', () => {
  it('retains the exact same write across restart and reconciles late transcript consumption', () => {
    const home = mkdtempSync(join(tmpdir(), 'claude-steer-journal-'));
    try {
      const nativeSessionId = '11111111-2222-4333-8444-555555555555';
      const path = join(home, nativeSessionId + '.jsonl');
      writeFileSync(path, JSON.stringify(fold(prompt)) + '\n');
      const stat = statSync(path);
      const attempt: ManagedClaudeSteerAttempt = {
        attemptId: 'a'.repeat(32), item: { turnId: 'om_fixture', content: prompt }, path, nativeSessionId, startOffset: stat.size,
        file: `${stat.dev}:${stat.ino}`, fingerprint, transport: 'inbox',
        pid: 42, processStart: 'fixture-process-start',
      };
      const journal = claudeSteerJournalDirectory(home, 'cli_test', 'session_1');
      persistClaudeSteerAttempt(journal, attempt);
      expect(readClaudeSteerAttempts(journal)).toEqual([attempt]);
      const damaged = 'd'.repeat(64);
      writeFileSync(join(journal, damaged + '.json'), 'partial');
      const invalid: string[] = [];
      expect(readClaudeSteerAttempts(journal, key => invalid.push(key))).toEqual([attempt]);
      expect(invalid).toEqual([damaged]);
      expect(invalid).not.toContain(claudeSteerAttemptKey(attempt.item));
      expect(inspectRetiredClaudeSteer(attempt)).toBe('unconsumed');
      expect(inspectRetiredClaudeSteer({ ...attempt, accountCopyPending: true })).toBe('unknown');
      const parked = { ...attempt, replayReady: true } as const;
      persistClaudeSteerAttempt(journal, parked, attempt);
      expect(readClaudeSteerAttempts(journal)).toEqual([parked]);
      expect(() => persistClaudeSteerAttempt(journal, attempt, attempt)).toThrow('changed');
      persistClaudeSteerAttempt(journal, attempt, parked);

      expect(() => persistClaudeSteerAttempt(journal, attempt)).toThrow('already exists');
      const [restored] = readClaudeSteerAttempts(journal);
      expect(drainTranscript(path, restored!.startOffset).events).toEqual([]);
      appendFileSync(path, JSON.stringify(fold(prompt, true)) + '\n');
      const delta = drainTranscript(path, restored!.startOffset);
      expect(observeClaudeInputReceipt('unseen', fingerprint, 'inbox', delta.events)).toBe('consumed');
      expect(inspectRetiredClaudeSteer(attempt)).toBe('consumed');
      expect(inspectRetiredClaudeSteer({ ...attempt, file: '0:0' })).toBe('unknown');
      appendFileSync(path, '{');
      expect(inspectRetiredClaudeSteer(attempt)).toBe('unknown');
      finishClaudeSteerAttempt(journal, restored!);
      expect(readClaudeSteerAttempts(journal)).toEqual([]);
      const nextAttempt = { ...attempt, attemptId: 'b'.repeat(32) };
      persistClaudeSteerAttempt(journal, nextAttempt);
      finishClaudeSteerAttempt(journal, attempt);
      expect(readClaudeSteerAttempts(journal)).toEqual([nextAttempt]);
      expect(readClaudeSteerAttempts(claudeSteerJournalDirectory(home, 'cli_other', 'session_1'))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
