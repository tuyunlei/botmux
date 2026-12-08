import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LarkTurnRecall, larkRecallNoticeRequest, larkRecallSource, recalledLarkInput, recallRoute, isRecallTurnId } from '../src/services/lark-turn-recall.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { mergeQueuedCliInput, replaceQueuedCliInputMembers } from '../src/utils/pending-input-queue.js';
import { containsUnknownFeishuFragment, renderFeishuInputFragments } from '../src/services/feishu-input-fragments.js';
import { redactGroupHistory } from '../src/core/plugins/turn-input/worker-input.js';

describe('Lark recall at turn submission', () => {
  let dir: string;
  let daemon: LarkTurnRecall;
  let worker: LarkTurnRecall;
  const source = { chatId: 'oc_test', messageId: 'om_source' };
  const native = { ...source, sessionId: 'native-session', turnId: 'om_source' };
  const delegated = { ...source, sessionId: 'other-topic-session', turnId: 'trg_proposal_a' };
  const sessions = [native.sessionId, delegated.sessionId, 'different-session'];

  beforeEach(() => {
    const scratch = process.env.BOTMUX_TEST_SCRATCH ?? tmpdir();
    mkdirSync(scratch, { recursive: true });
    dir = mkdtempSync(join(scratch, 'lark-turn-recall-'));
    daemon = new LarkTurnRecall(dir, 'cli_test');
    worker = new LarkTurnRecall(dir, 'cli_test');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('uses one tombstone for native and delegated input, even when staging happens after recall', () => {
    daemon.stage(native);
    daemon.recall(source.chatId, source.messageId);
    daemon.stage(delegated);
    const before = worker.checkInput(native.sessionId, native.turnId);
    expect(before).toEqual([source.messageId]);
    expect(worker.checkInput(delegated.sessionId, delegated.turnId)).toEqual(before);
    expect(recalledLarkInput(before)).toContain(source.messageId);
    expect(daemon.pendingNotices(sessions)).toEqual([]);
  });

  it('retains a post-submission notice for the actual receiving session across duplicate recall and reopen', () => {
    daemon.stage(native);
    daemon.stage(delegated);
    expect(worker.checkInput(delegated.sessionId, delegated.turnId)).toEqual([]);
    worker.recordSubmission(delegated.sessionId, delegated.turnId);
    daemon.recall(source.chatId, source.messageId);
    const restarted = new LarkTurnRecall(dir, 'cli_test');
    restarted.recall(source.chatId, source.messageId);
    const [notice] = restarted.pendingNotices(sessions);
    expect(notice).toMatchObject({ ...delegated, disposition: 'notice' });
    expect(worker.placeholders(delegated.sessionId, delegated.turnId)).toEqual([]);
    expect(restarted.pendingNotices([native.sessionId])).toEqual([]);
    expect(restarted.ownedRecalls(source.chatId, delegated.sessionId, recallRoute(source.chatId))).toEqual([source.messageId]);
    expect(larkRecallNoticeRequest(notice!)).toMatchObject({
      target: { sessionId: delegated.sessionId },
      envelope: { payload: { event: 'message_recalled', messageId: source.messageId } },
      presentation: { topicMessage: null, thinking: 'hidden' },
      options: { suppressFinalOutput: true },
    });
    expect(larkRecallNoticeRequest(notice!).instruction).toContain(notice!.id);
    restarted.consume(delegated.sessionId, notice!.id);
    expect(restarted.pendingNotices(sessions)).toEqual([]);
    expect(worker.checkInput(delegated.sessionId, delegated.turnId)).toEqual([source.messageId]);
  });

  it('isolates app and chat and leaves non-Lark schedule/bridge input eligible', () => {
    daemon.stage(native);
    new LarkTurnRecall(dir, 'cli_other').recall(source.chatId, source.messageId);
    daemon.recall('oc_other', source.messageId);
    expect(worker.checkInput(native.sessionId, native.turnId)).toEqual([]);
    worker.recordSubmission(native.sessionId, native.turnId);
    daemon.recall(source.chatId, source.messageId);
    for (const turn of ['sched_test:run', 'trg_bridge']) {
      expect(larkRecallSource(source.chatId, turn)).toBeUndefined();
      expect(worker.checkInput(native.sessionId, turn)).toEqual([]);
    }
    expect(daemon.pendingNotices(sessions)).toMatchObject([{ ...native, disposition: 'notice' }]);
  });

  it('records native queue admission for a merged member without consuming its write attempt', () => {
    const member = { ...native, turnId: 'om_second', messageId: 'om_second' };
    daemon.stageMany([native, member]);
    worker.beginAttempt(native.sessionId, native.turnId, 'queued-attempt', 'claude', [], [], undefined, [member.turnId]);
    worker.markAttemptSubmitting('queued-attempt');
    daemon.recall(member.chatId, member.messageId);
    expect(daemon.pendingNotices(sessions)).toEqual([]);
    worker.recordNativeQueueAdmission(native.sessionId, 'queued-attempt');
    expect(worker.hasConfirmedSubmission(native.sessionId, native.turnId)).toBe(false);
    expect(worker.getAttempt(native.sessionId, native.turnId)?.id).toBe('queued-attempt');
    expect(daemon.pendingNotices(sessions)).toMatchObject([{ ...member, disposition: 'notice' }]);

    worker.resolveAttempt(native.sessionId, 'queued-attempt', 'untouched');
    expect(daemon.pendingNotices(sessions)).toMatchObject([{ ...member, disposition: 'notice' }]);
    expect(worker.checkInput(native.sessionId, native.turnId)).toEqual([]);
    expect(worker.checkInput(member.sessionId, member.turnId)).toEqual([member.messageId]);
    daemon.recall(native.chatId, native.messageId);
    expect(daemon.pendingNotices(sessions).sort((a, b) => a.messageId.localeCompare(b.messageId)))
      .toMatchObject([{ ...member, disposition: 'notice' }, { ...native, disposition: 'notice' }]);
  });

  it('replaces a queued delegated turn in the actual worker drain before calling its adapter', async () => {
    const { scope, flush } = workerSubmitHarness();
    const input = { ...delegated, sessionId: scope.sessionId, turnId: scope.pendingMessages[0].turnId };
    daemon.stage(input);
    daemon.recall(source.chatId, source.messageId);
    scope.workerLarkRecall = () => worker;
    scope.recalledLarkInput = recalledLarkInput;
    Object.assign(scope, { isRecallTurnId });
    for (const name of ['workerRecallPlaceholders', 'mayWriteWorkerRecall', 'finishWorkerRecallWrite']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    scope.removePromptContextForTurn = vi.fn();
    const write = vi.fn(async (_backend: unknown, _text: string) => ({ submitted: true }));
    scope.cliAdapter.writeInput = write;
    await flush();
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]?.[1]).toBe(recalledLarkInput([source.messageId]));
    expect(daemon.pendingNotices([input.sessionId])).toEqual([]);
    expect(worker.placeholders(input.sessionId, input.turnId)).toEqual([]);
  });

  it('rechecks a withdrawal that arrives after the worker prepared the prompt but before the write', async () => {
    const { scope, flush } = workerSubmitHarness();
    const input = { ...native, sessionId: scope.sessionId, turnId: scope.pendingMessages[0].turnId };
    daemon.stage(input);
    scope.workerLarkRecall = () => worker;
    scope.recalledLarkInput = recalledLarkInput;
    Object.assign(scope, { isRecallTurnId });
    for (const name of ['workerRecallPlaceholders', 'mayWriteWorkerRecall', 'finishWorkerRecallWrite']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    scope.removePromptContextForTurn = vi.fn();
    const write = vi.fn(async (_backend: unknown, _text: string) => ({ submitted: true }));
    scope.cliAdapter.writeInput = write;
    const transaction = scope.runAmbiguousSubmissionTransaction;
    scope.runAmbiguousSubmissionTransaction = (...args: unknown[]) => {
      daemon.recall(source.chatId, source.messageId);
      return transaction(...args);
    };
    await flush();
    if (!write.mock.calls.length) await flush();
    expect(write.mock.calls.map(([, text]) => text)).toEqual([recalledLarkInput([source.messageId])]);
    expect(daemon.pendingNotices([input.sessionId])).toEqual([]);
    expect(worker.placeholders(input.sessionId, input.turnId)).toEqual([]);
  });

  it('rechecks an opaque Feishu fragment on an otherwise source-free turn before handing it to the adapter', async () => {
    const { scope, flush } = workerSubmitHarness();
    const head = scope.pendingMessages[0];
    head.content = 'keep current request\n' + renderFeishuInputFragments([{ text: 'legacy quoted content' }]);
    Object.assign(scope, {
      lastInitConfig: { ...scope.lastInitConfig, larkAppId: 'cli_test', chatId: source.chatId },
      config: { ...scope.config, session: { ...scope.config?.session, dataDir: dir } },
      LarkTurnRecall, isRecallTurnId, containsUnknownFeishuFragment, redactGroupHistory,
      removePromptContextForTurn: vi.fn(),
    });
    for (const name of ['opaqueFeishuInputScope', 'workerLarkRecall', 'redactWorkerGroupHistory']) {
      scope[name] = loadWorkerFunction(name, scope);
    }
    const write = vi.fn(async (_backend: unknown, _text: string) => ({ submitted: true }));
    scope.cliAdapter.writeInput = write;
    const transaction = scope.runAmbiguousSubmissionTransaction;
    scope.runAmbiguousSubmissionTransaction = (...args: unknown[]) => {
      daemon.recall(source.chatId, source.messageId);
      return transaction(...args);
    };
    await flush();
    if (!write.mock.calls.length) await flush();
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]?.[1]).toContain('keep current request');
    expect(write.mock.calls[0]?.[1]).not.toContain('legacy quoted content');
  });

  it('keeps the surviving member of a coalesced queue batch after Feishu recall', () => {
    const caller = { senderType: 'user' as const, requestLarkAppId: 'cli_test', requestUserOpenId: 'ou_test' };
    const first = { turnId: native.turnId, content: 'native', trustedCaller: caller };
    const secondSource = { ...native, turnId: 'om_second', messageId: 'om_second' };
    const next = { turnId: secondSource.turnId, content: 'delegated', trustedCaller: caller };
    daemon.stage(native);
    daemon.stage(secondSource);
    const queue = [first];
    expect(mergeQueuedCliInput(queue, next)).toBe(true);
    daemon.beginAttempt(native.sessionId, next.turnId, 'merged-draft', 'claude:fixture', [], [], undefined, [native.turnId]);
    const scope = {
      sessionId: native.sessionId, lastInitConfig: { larkAppId: 'cli_test' }, config: { session: { dataDir: dir } },
      LarkTurnRecall, replaceQueuedCliInputMembers, removePromptContextForTurn: vi.fn(), emitTurnTerminal: vi.fn(),
    };
    const prune = loadWorkerFunction('pruneRecalledQueuedBatch', scope);
    daemon.recall(native.chatId, native.messageId);
    expect(() => worker.submitAtBoundary(native.sessionId, next.turnId, 'merged-draft',
      () => { throw new Error('late recall'); }, () => { throw new Error('unexpected native write'); },
    )).toThrow('late recall');
    worker.resolveAttempt(native.sessionId, 'merged-draft', 'untouched');
    expect(prune(queue[0])).toBe(true);
    expect(queue[0]).toMatchObject({ turnId: next.turnId, content: 'delegated' });
    expect(scope.emitTurnTerminal).toHaveBeenCalledWith(native.turnId, 'cancelled', 'lark_message_recalled');
    worker.beginAttempt(native.sessionId, next.turnId, 'survivor', 'claude:fixture', []);
    worker.resolveAttempt(native.sessionId, 'survivor', 'submitted');
    expect(worker.hasConfirmedSubmission(native.sessionId, native.turnId)).toBe(false);
    expect(worker.hasConfirmedSubmission(native.sessionId, next.turnId)).toBe(true);
  });
});
