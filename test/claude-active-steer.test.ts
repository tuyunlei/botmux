import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const nativeSessionId = '11111111-2222-4333-8444-555555555555';

it('commits a managed durable steer only after its exact native consumption event', () => {
  const turnId = 'om_durable';
  const path = join('/fixture', nativeSessionId + '.jsonl');
  const sendNative = vi.fn();
  const commit = vi.fn();
  const attempt = { item: { turnId, content: 'durable follow-up', dispatchAttempt: 7, durablePrimaryInbox: true }, status: 'held', path };
  const scope = {
    cliAdapter: { claudeDataDir: '/fixture' }, lastInitConfig: { adoptMode: false },
    basename, claudeSteerReceipts: [attempt], refreshClaudeSteerReceipt: vi.fn(),
    acknowledgeNativeInputConsumed: sendNative, acknowledgeTurnInputCommitted: commit,
    deferTurnInputCommitUntilSubmission: () => true,
    persistClaudeSteerAttempt: vi.fn(), claudeSteerJournal: '/fixture',
  };
  Object.assign(scope, {
    commitConsumedClaudeSteer: loadWorkerFunction('commitConsumedClaudeSteer', scope),
    persistAndPublishDurableClaudeReceipt: loadWorkerFunction('persistAndPublishDurableClaudeReceipt', scope),
  });
  const notify = loadWorkerFunction('notifyNativeTranscriptConsumedLarkTurn', scope);
  const turn = { turnId, dispatchAttempt: 7, userUuid: 'native-user' };
  const evidence = { fullContentMatch: true, sourceJsonlPath: path };
  notify(turn, evidence);
  expect(commit).not.toHaveBeenCalled();
  expect(sendNative).not.toHaveBeenCalled();
  attempt.status = 'consumed';
  notify(turn, evidence);
  expect(sendNative).toHaveBeenCalledExactlyOnceWith(turnId, 'claude_transcript_user_record', nativeSessionId, 'native-user', 7, undefined);
  expect(scope.persistClaudeSteerAttempt).toHaveBeenCalledWith('/fixture',
    expect.objectContaining({ nativeReceipt: { nativeSessionId, nativeTurnId: 'native-user' } }), attempt);
  expect(scope.persistClaudeSteerAttempt.mock.invocationCallOrder[0]).toBeLessThan(sendNative.mock.invocationCallOrder[0]!);
  expect(commit).toHaveBeenCalledExactlyOnceWith(turnId, 7, true);
  expect(sendNative.mock.invocationCallOrder[0]).toBeLessThan(commit.mock.invocationCallOrder[0]!);
});

