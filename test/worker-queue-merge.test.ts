import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import {
  handoffQueuedDurableInputsOnBackendExit,
  inputForcesSerialTurn,
  mergeQueuedCliInput,
  pendingInputMayFlush,
  pendingInputAllowsTypeAhead,
  resetPreservingPendingCliInputs,
  shouldDeferArgsBakedDurablePrompt,
  shouldDeferInitialPromptForArgLimit,
  shouldStopPendingBatch,
  terminalReleasesDurableTurn,
  automaticScheduledInputTask,
  coalesceAutomaticScheduledInputs,
} from '../src/utils/pending-input-queue.js';

const imOrigin = {
  listenerAppId: 'listener', meetingId: 'meeting', memberId: 'member',
  memberEpoch: 1, agentAppId: 'agent', ownerBootId: 'boot', ownerEpoch: 1,
  membershipGeneration: 1, sinkOwnerGeneration: 1,
  receiverSessionId: 'receiver', larkMessageId: 'im-1',
};

describe('mergeQueuedCliInput', () => {
  it('returns false when there is no queued message to merge into', () => {
    const pending: Array<{ content: string; turnId?: string }> = [];

    expect(mergeQueuedCliInput(pending, { content: 'next', turnId: 't2' })).toBe(false);
    expect(pending).toEqual([]);
  });

  it('merges incremental queued messages into the pending tail', () => {
    const trustedCaller = {
      requestUserOpenId: 'ou_same', requestUserUnionId: 'on_same',
      requestLarkAppId: 'app', senderType: 'user' as const,
    };
    const pending = [{ content: 'first', turnId: 't1', trustedCaller }];

    expect(mergeQueuedCliInput(pending, { content: 'second', turnId: 't2', trustedCaller })).toBe(true);

    expect(pending).toEqual([{
      content: 'first\n\nsecond', turnId: 't2', trustedCaller,
      structuredSourceTurnIds: ['t1', 't2'],
      mergedInputs: [{ content: 'first', turnId: 't1' }, { content: 'second', turnId: 't2' }],
    }]);
  });

  it('does not split already admitted text by schedule provenance or change the active credentials', () => {
    const human = { senderType: 'user' as const, requestUserOpenId: 'ou_sender', requestLarkAppId: 'app' };
    const scheduled = Object.freeze({ ...human, source: 'schedule_creator' as const, taskId: 'task' });
    for (const [first, second] of [[scheduled, human], [human, scheduled]]) {
      const head = { content: 'first', turnId: 'trg_first', trustedCaller: first };
      expect(mergeQueuedCliInput([head], { content: 'next', turnId: 'trg_second', trustedCaller: second })).toBe(true);
      expect(head.content).toBe('first\n\nnext');
      expect(head.trustedCaller).toBe(first);
    }
  });

  it('keeps schedule merges within one verified caller and outside continuations', () => {
    const caller = { senderType: 'user' as const, requestUserOpenId: 'ou_a', requestUserUnionId: 'on_a', requestLarkAppId: 'app' };
    const scheduled = Object.freeze({ ...caller, source: 'schedule_creator' as const, taskId: 'task' });
    const taskContinuation = { appId: 'app', openId: 'ou_a', sourceSessionId: 'session', sourceTurnId: 'turn' };
    for (const other of [
      { requestLarkAppId: 'other' }, { requestUserOpenId: 'ou_b' }, { requestUserUnionId: 'on_b' },
      { senderType: 'bot' as const }, { senderType: undefined }, { taskContinuation },
      { source: 'failed_turn_recovery' as const },
    ]) {
      const head = { content: 'first', turnId: 'trg_first', trustedCaller: scheduled };
      expect(mergeQueuedCliInput([head], {
        content: 'next', turnId: 'trg_second', trustedCaller: { ...caller, ...other },
      })).toBe(false);
      expect(head.content).toBe('first');
    }
  });

  it('never merges queue items across trusted caller boundaries', () => {
    const pending = [{
      content: 'first', turnId: 't1',
      trustedCaller: { requestUserUnionId: 'on_a', requestLarkAppId: 'app', senderType: 'user' as const },
    }];
    expect(mergeQueuedCliInput(pending, {
      content: 'second', turnId: 't2',
      trustedCaller: { requestUserUnionId: 'on_b', requestLarkAppId: 'app', senderType: 'user' as const },
    })).toBe(false);
    expect(pending).toHaveLength(1);
  });

  it('never coalesces mixed conditional and unmarked envelopes in either direction', () => {
    const trustedCaller = {
      requestUserOpenId: 'ou_same', requestUserUnionId: 'on_same',
      requestLarkAppId: 'app', senderType: 'user' as const,
    };
    const marked = {
      content: 'marked', turnId: 'om_marked', queueIfOtherSender: true as const, trustedCaller,
    };
    const unmarked = { content: 'unmarked', turnId: 'om_unmarked', trustedCaller };
    expect(mergeQueuedCliInput([unmarked], marked)).toBe(false);
    expect(mergeQueuedCliInput([marked], unmarked)).toBe(false);
  });

  it('never merges different source tasks from the same reply bot', () => {
    const caller = (openId: string, sourceTurnId: string) => ({
      requestUserOpenId: 'ou_reply_bot', requestUserUnionId: 'on_reply_bot',
      requestLarkAppId: 'app', senderType: 'bot' as const,
      taskContinuation: {
        appId: 'app', openId, sourceSessionId: 'source-session', sourceTurnId,
      },
    });
    const pending = [{
      content: 'task A result', turnId: 'om_reply_a',
      trustedCaller: caller('ou_human_a', 'om_source_a'),
    }];

    expect(mergeQueuedCliInput(pending, {
      content: 'task B result', turnId: 'om_reply_b',
      trustedCaller: caller('ou_human_b', 'om_source_b'),
    })).toBe(false);
    expect(pending).toEqual([{
      content: 'task A result', turnId: 'om_reply_a',
      trustedCaller: caller('ou_human_a', 'om_source_a'),
    }]);
  });

  it('retains ordinary merge behavior for the exact same continuation principal', () => {
    const trustedCaller = {
      requestUserOpenId: 'ou_reply_bot', requestUserUnionId: 'on_reply_bot',
      requestLarkAppId: 'app', senderType: 'bot' as const,
      taskContinuation: {
        appId: 'app', openId: 'ou_human', sourceSessionId: 'source-session',
        sourceTurnId: 'om_source',
      },
    };
    const pending = [{ content: 'first', turnId: 'om_reply_a', trustedCaller }];

    expect(mergeQueuedCliInput(pending, {
      content: 'second', turnId: 'om_reply_b',
      trustedCaller: { ...trustedCaller, taskContinuation: { ...trustedCaller.taskContinuation } },
    })).toBe(true);
    expect(pending[0]).toMatchObject({
      content: 'first\n\nsecond', turnId: 'om_reply_b', trustedCaller,
    });
  });

  it('never merges across a durable envelope boundary in either direction', () => {
    const durableTail = [{ content: 'meeting envelope', turnId: 'delivery', dispatchAttempt: 1 }];
    expect(mergeQueuedCliInput(durableTail, { content: 'human follow-up', turnId: 'im-1' })).toBe(false);
    expect(durableTail).toEqual([{ content: 'meeting envelope', turnId: 'delivery', dispatchAttempt: 1 }]);

    const ordinaryTail = [{ content: 'human turn', turnId: 'im-1' }];
    expect(mergeQueuedCliInput(ordinaryTail, {
      content: 'meeting envelope', turnId: 'delivery', dispatchAttempt: 1,
    })).toBe(false);
    expect(ordinaryTail).toEqual([{ content: 'human turn', turnId: 'im-1' }]);
  });

  it('never merges a transport command that represents different logical content', () => {
    const deferred = [{
      content: '/botmux-initial-prompt',
      logicalContent: 'full original prompt',
      turnId: 't1',
    }];
    expect(mergeQueuedCliInput(deferred, { content: 'next', turnId: 't2' })).toBe(false);
    expect(mergeQueuedCliInput([{ content: 'ordinary', turnId: 't1' }], {
      content: '/botmux-initial-prompt',
      logicalContent: 'full original prompt',
      turnId: 't2',
    })).toBe(false);
  });

  it('never merges a turn that carries an automatic native title', () => {
    const pending = [{
      content: '<user_message>@Bot first task</user_message>',
      nativeSessionTitle: '[BotMux·Lark] first task',
      nativeSessionTitlePrompt: 'first task',
      turnId: 't1',
    }];

    expect(mergeQueuedCliInput(pending, { content: 'second task', turnId: 't2' })).toBe(false);
    expect(pending).toEqual([{
      content: '<user_message>@Bot first task</user_message>',
      nativeSessionTitle: '[BotMux·Lark] first task',
      nativeSessionTitlePrompt: 'first task',
      turnId: 't1',
    }]);

    expect(mergeQueuedCliInput([{ content: 'ordinary', turnId: 't1' }], {
      content: '<user_message>@Bot first task</user_message>',
      nativeSessionTitle: '[BotMux·Lark] first task',
      turnId: 't2',
    })).toBe(false);
  });

  it('never merges queued explicit meeting IM turns or batches them on one live origin', () => {
    const pending = [{ content: 'human A', turnId: 'im-1', vcMeetingImTurnOrigin: imOrigin }];
    expect(mergeQueuedCliInput(pending, {
      content: 'human B',
      turnId: 'im-2',
      vcMeetingImTurnOrigin: { ...imOrigin, larkMessageId: 'im-2' },
    })).toBe(false);
    expect(pending).toHaveLength(1);

    expect(pendingInputAllowsTypeAhead(true, false, pending[0])).toBe(false);
    expect(shouldStopPendingBatch(pending[0], {
      content: 'human B',
      turnId: 'im-2',
      vcMeetingImTurnOrigin: { ...imOrigin, larkMessageId: 'im-2' },
    })).toBe(true);
  });
  it('preserves every journal lineage and the earliest save age when two restored inputs merge', () => {
    const trustedCaller = {
      requestUserOpenId: 'ou_same', requestLarkAppId: 'app', senderType: 'user' as const,
    };
    const pending = [{
      content: 'first', turnId: 'om_first', trustedCaller,
      unsentInputRecovery: { ids: ['journal-first'], savedAtMs: 1_000 },
    }];
    const next = {
      content: 'second', turnId: 'om_second', trustedCaller,
      unsentInputRecovery: { ids: ['journal-second', 'journal-folded'], savedAtMs: 2_000 },
    };

    expect(mergeQueuedCliInput(pending, next)).toBe(true);

    expect(pending[0]?.unsentInputRecovery).toEqual({
      ids: ['journal-first', 'journal-second', 'journal-folded'], savedAtMs: 1_000,
    });
  });
});

describe('inputForcesSerialTurn', () => {
  const continuationCaller = {
    requestUserOpenId: 'ou_reply_bot', requestLarkAppId: 'app', senderType: 'bot' as const,
    taskContinuation: {
      appId: 'app', openId: 'ou_human', sourceSessionId: 'source-session', sourceTurnId: 'om_source',
    },
  };

  it('keeps an explicitly serial input serial', () => {
    expect(inputForcesSerialTurn({ queueAfterActiveTurn: true })).toBe(true);
  });

  it('does not infer a serial boundary from continuation metadata without the explicit flag', () => {
    expect(inputForcesSerialTurn({ trustedCaller: continuationCaller })).toBe(false);
    expect(inputForcesSerialTurn({
      queueAfterActiveTurn: true,
      trustedCaller: continuationCaller,
    })).toBe(true);
  });

  it('leaves ordinary inputs on the normal type-ahead path', () => {
    expect(inputForcesSerialTurn({})).toBe(false);
    expect(inputForcesSerialTurn({
      trustedCaller: { requestUserOpenId: 'ou_human', requestLarkAppId: 'app', senderType: 'user' as const },
    })).toBe(false);
    expect(inputForcesSerialTurn({
      trustedCaller: { requestUserOpenId: 'ou_reply_bot', requestLarkAppId: 'app', senderType: 'bot' as const },
    })).toBe(false);
  });

  it('does not serialize callerless input solely because a continuation owns the active turn', () => {
    expect(inputForcesSerialTurn({}, continuationCaller)).toBe(false);
    expect(inputForcesSerialTurn({
      trustedCaller: { requestUserOpenId: 'ou_other', requestLarkAppId: 'app', senderType: 'user' as const },
    }, continuationCaller)).toBe(false);
    expect(inputForcesSerialTurn({}, {
      requestUserOpenId: 'ou_human', requestLarkAppId: 'app', senderType: 'user' as const,
    })).toBe(false);
  });
});

describe('sendToPty serial admission', () => {
  it('honors explicit queueAfterActiveTurn without inferring serial from active continuation metadata', () => {
    const activeTurnAuthority = new ActiveTurnAuthority();
    const activeCaller = {
      requestUserOpenId: 'ou_reply_bot', requestLarkAppId: 'app', senderType: 'bot' as const,
      taskContinuation: {
        appId: 'app', openId: 'ou_human_a', sourceSessionId: 'source', sourceTurnId: 'om_source_a',
      },
    };
    expect(activeTurnAuthority.reserve({ turnId: 'om_active_a', caller: activeCaller })).toBe(true);
    expect(activeTurnAuthority.markStarted({ turnId: 'om_active_a', caller: activeCaller })).toBe(true);
    const pendingMessages: any[] = [];
    const sendToPty = loadWorkerFunction<(content: string, turnId?: string, opts?: any) => boolean>('sendToPty', {
      rememberTurnLinkRefMode: () => {},
      inputForcesSerialTurn,
      activeTurnAuthority,
      traexAutoModelRuntimeEligible: () => false,
      traexAutoModelController: undefined,
      deferTurnInputCommitUntilSubmission: () => false,
      pendingMessages,
      // Stop immediately after the item is materialized; the queue envelope is
      // the behavior under test, not a real backend write.
      initPromptMaterialized: false,
      log: () => {},
    });

    expect(sendToPty('unverified follow-up', 'om_followup_b')).toBe(true);
    expect(pendingMessages).toHaveLength(1);
    expect(pendingMessages[0].queueAfterActiveTurn).toBeUndefined();
    expect(sendToPty('explicit serial follow-up', 'om_followup_c', { queueAfterActiveTurn: true })).toBe(true);
    expect(pendingMessages[1]).toMatchObject({
      turnId: 'om_followup_c', queueAfterActiveTurn: true,
    });
  });

  it('keeps human input steerable during a schedule without changing its caller', () => {
    const activeTurnAuthority = new ActiveTurnAuthority();
    const activeCaller = { source: 'schedule_creator' as const, taskId: 'task0001',
      requestUserOpenId: 'ou_human_a', requestLarkAppId: 'app', senderType: 'user' as const };
    expect(activeTurnAuthority.reserve({ turnId: 'schedule:task0001:11111111-2222-3333-4444-555555555555', caller: activeCaller })).toBe(true);
    expect(activeTurnAuthority.markStarted({ turnId: 'schedule:task0001:11111111-2222-3333-4444-555555555555', caller: activeCaller })).toBe(true);
    const pendingMessages: any[] = [];
    const sendToPty = loadWorkerFunction<(content: string, turnId?: string, opts?: any) => boolean>('sendToPty', {
      rememberTurnLinkRefMode: () => {},
      inputForcesSerialTurn,
      activeTurnAuthority,
      traexAutoModelRuntimeEligible: () => false,
      traexAutoModelController: undefined,
      deferTurnInputCommitUntilSubmission: () => false,
      pendingMessages,
      // Stop immediately after the item is materialized; the queue envelope is
      // the behavior under test, not a real backend write.
      initPromptMaterialized: false,
      log: () => {},
    });

    expect(sendToPty('follow-up', 'om_followup_b', { trustedCaller: { ...activeCaller, source: undefined } })).toBe(true);
    expect(pendingMessages).toHaveLength(1);
    expect(pendingMessages[0].queueAfterActiveTurn).toBeUndefined();
    expect(inputForcesSerialTurn({ trustedCaller: activeCaller }, {})).toBe(false);
    expect(inputForcesSerialTurn({ queueAfterActiveTurn: true }, activeCaller)).toBe(true);
    expect(activeTurnAuthority.releaseExact({ turnId: 'schedule:task0001:11111111-2222-3333-4444-555555555555' })).toBeTruthy();
    const next = pendingMessages[0];
    expect(activeTurnAuthority.reserve({ turnId: next.turnId, caller: next.trustedCaller })).toBe(true);
    expect(activeTurnAuthority.snapshot()?.caller?.source).toBeUndefined();
    expect(activeTurnAuthority.snapshot()?.caller?.requestUserOpenId).toBe('ou_human_a');
  });
});

describe('daemon-message serial admission', () => {
  it('preserves explicit queueAfterActiveTurn on promoted continuation without inferring from taskContinuation', async () => {
    const activeTurnAuthority = new ActiveTurnAuthority();
    const activeCaller = {
      requestUserOpenId: 'ou_other', requestLarkAppId: 'app', senderType: 'user' as const,
    };
    expect(activeTurnAuthority.reserve({ turnId: 'om_running', caller: activeCaller })).toBe(true);
    expect(activeTurnAuthority.markStarted({ turnId: 'om_running', caller: activeCaller })).toBe(true);
    const sendToPty = vi.fn(() => true);
    const sent: any[] = [];
    const scope: Record<string, any> = {
      activeTurnAuthority,
      inputForcesSerialTurn,
      crossPrincipalIsolationOn: () => true,
      lastInitConfig: { adoptMode: false, cliId: 'claude-code' },
      restoredDeploymentTurnId: undefined,
      backend: {}, crashDiagnosticStopped: false,
      discardDeploymentContinuation: vi.fn(), applyWorkerLaunchModel: vi.fn(),
      applyRespawnConfigPatch: vi.fn(), respawnConfigPatchFromMessage: vi.fn(() => ({})),
      finalHandoffAdmissionEnabled: false,
      isOrdinaryImTurnId: () => false,
      tmuxScrolledHalfPages: 0,
      sendToPty,
      deferTurnInputCommitUntilSubmission: () => false,
      acknowledgeTurnInputCommitted: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
    scope.activeTurnBlocks = loadWorkerFunction('activeTurnBlocks', scope);
    const receive = loadWorkerFunction<(raw: unknown) => Promise<void>>('handleContractDaemonMessage', scope);

    await receive({
      type: 'message', content: 'promoted tail', turnId: 'om_promoted',
      queueAfterActiveTurn: true,
      trustedCaller: {
        requestUserOpenId: 'ou_receipt_bot', requestLarkAppId: 'app', senderType: 'bot',
        taskContinuation: {
          appId: 'app', openId: 'ou_source_human', sourceSessionId: 'source', sourceTurnId: 'om_source',
        },
      },
    });

    expect(sent.filter(msg => msg.type === 'turn_input_rejected')).toEqual([]);
    expect(sendToPty).toHaveBeenCalledOnce();
    expect(sendToPty.mock.calls[0]?.[2]).toMatchObject({ queueAfterActiveTurn: true });
  });

  it.each([false, true])('queues a public successor during a private Claude turn (promoted activation: %s)', async (promoted) => {
    const activeTurnAuthority = new ActiveTurnAuthority();
    const activeCaller = {
      requestUserOpenId: 'ou_other', requestLarkAppId: 'app', senderType: 'user' as const,
    };
    expect(activeTurnAuthority.reserve({ turnId: 'trg_duty_history_test', caller: activeCaller })).toBe(true);
    expect(activeTurnAuthority.markStarted({ turnId: 'trg_duty_history_test', caller: activeCaller })).toBe(true);
    const sendToPty = vi.fn(() => true);
    const sent: any[] = [];
    const scope: Record<string, any> = {
      activeTurnAuthority,
      inputForcesSerialTurn,
      crossPrincipalIsolationOn: () => true,
      lastInitConfig: { adoptMode: false, cliId: 'claude-code' },
      restoredDeploymentTurnId: undefined,
      backend: {}, crashDiagnosticStopped: false,
      discardDeploymentContinuation: vi.fn(), applyWorkerLaunchModel: vi.fn(),
      applyRespawnConfigPatch: vi.fn(), respawnConfigPatchFromMessage: vi.fn(() => ({})),
      finalHandoffAdmissionEnabled: false,
      isOrdinaryImTurnId: () => false,
      tmuxScrolledHalfPages: 0,
      sendToPty,
      deferTurnInputCommitUntilSubmission: () => false,
      acknowledgeTurnInputCommitted: vi.fn(),
      send: (msg: any) => sent.push(msg),
      log: vi.fn(),
    };
    scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
    scope.activeTurnBlocks = loadWorkerFunction('activeTurnBlocks', scope);
    const receive = loadWorkerFunction<(raw: unknown) => Promise<void>>('handleContractDaemonMessage', scope);

    await receive({
      type: 'message', content: 'public successor', turnId: 'om_successor',
      ...(promoted ? { queuedActivationToken: 'promoted' } : {}),
      trustedCaller: activeCaller,
    });

    expect(sent.filter(msg => msg.type === 'turn_input_rejected')).toEqual([]);
    expect(sendToPty).toHaveBeenCalledOnce();
    expect(sendToPty.mock.calls[0]?.[2]).toMatchObject({ queueAfterActiveTurn: true });
  });
});

describe('handoffQueuedDurableInputsOnBackendExit', () => {
  it('hands off every queued durable generation while preserving ordinary input order', () => {
    const ordinaryBefore = { content: 'ordinary before', turnId: 'im-1' };
    const durableOne = { content: 'delivery one', turnId: 'delivery-1', dispatchAttempt: 1 };
    const ordinaryAfter = { content: 'ordinary after', turnId: 'im-2' };
    const durableTwo = { content: 'delivery two', turnId: 'delivery-2', dispatchAttempt: 4 };
    const pending = [ordinaryBefore, durableOne, ordinaryAfter, durableTwo];

    const handedOff = handoffQueuedDurableInputsOnBackendExit(
      pending,
      { intentionalRestart: false },
    );

    expect(handedOff).toEqual([durableOne, durableTwo]);
    expect(pending).toEqual([ordinaryBefore, ordinaryAfter]);
  });

  it('preserves the complete queue for an intentional in-worker restart', () => {
    const pending = [
      { content: 'ordinary', turnId: 'im-1' },
      { content: 'delivery', turnId: 'delivery-1', dispatchAttempt: 2 },
    ];
    const snapshot = [...pending];

    expect(handoffQueuedDurableInputsOnBackendExit(
      pending,
      { intentionalRestart: true },
    )).toEqual([]);
    expect(pending).toEqual(snapshot);
  });
});

describe('initial prompt args deferral', () => {
  it('does not defer queue-input CLIs even when the prompt exceeds the limit', () => {
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: false,
      prompt: 'x'.repeat(10_000),
      maxInitialPromptArgBytes: 4096,
    })).toBe(false);
  });

  it('keeps args-baked prompts at or below the adapter byte limit on argv', () => {
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: 'abcd',
      maxInitialPromptArgBytes: 4,
    })).toBe(false);
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: '你', // 3 UTF-8 bytes, not 1 JS code unit.
      maxInitialPromptArgBytes: 3,
    })).toBe(false);
  });

  it('defers args-baked prompts whose UTF-8 byte length exceeds the adapter limit', () => {
    expect(shouldDeferInitialPromptForArgLimit({
      passesInitialPromptViaArgs: true,
      prompt: '你', // 3 UTF-8 bytes.
      maxInitialPromptArgBytes: 2,
    })).toBe(true);
  });
});

describe('durable turn queue boundary', () => {
  it('routes an args-baked cold durable prompt through the owned queue by default', () => {
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: true,
      adoptMode: false,
      dispatchAttempt: 1,
    })).toBe(true);
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: true,
      adoptMode: false,
      queuedActivationToken: 'activation',
    })).toBe(true);
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: true,
      adoptMode: false,
    })).toBe(false);
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: false,
      adoptMode: false,
      dispatchAttempt: 1,
    })).toBe(false);
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: true,
      adoptMode: true,
      dispatchAttempt: 1,
    })).toBe(false);
  });

  it('keeps a fresh durable prompt on argv only for an adapter that guarantees it', () => {
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: true,
      durableInitialPromptViaArgs: true,
      adoptMode: false,
      dispatchAttempt: 1,
    })).toBe(false);
    expect(shouldDeferArgsBakedDurablePrompt({
      passesInitialPromptViaArgs: true,
      durableInitialPromptViaArgs: true,
      adoptMode: false,
      queuedActivationToken: 'activation',
    })).toBe(false);
  });

  it('disables type-ahead while either the active or next turn is durable', () => {
    expect(pendingInputAllowsTypeAhead(true, false, { content: 'im' })).toBe(true);
    expect(pendingInputAllowsTypeAhead(true, true, { content: 'im' })).toBe(false);
    expect(pendingInputAllowsTypeAhead(true, false, { content: 'delivery', dispatchAttempt: 1 })).toBe(false);
  });

  it('disables type-ahead while a direct RPC turn is still active', () => {
    expect(pendingInputAllowsTypeAhead(true, false, { content: 'follow-up' }, true)).toBe(false);
    expect(pendingInputAllowsTypeAhead(true, false, { content: 'follow-up' }, false)).toBe(true);
  });

  it('forces separate idle edges for durable attempts and explicit serial batches', () => {
    expect(shouldStopPendingBatch(
      { content: 'delivery', dispatchAttempt: 1 },
      { content: 'user follow-up' },
    )).toBe(true);
    expect(shouldStopPendingBatch(
      { content: 'user turn' },
      { content: 'delivery', dispatchAttempt: 1 },
    )).toBe(true);
    expect(shouldStopPendingBatch(
      { content: 'serial turn 1' },
      { content: 'serial turn 2' },
      false,
    )).toBe(true);
    expect(shouldStopPendingBatch(
      { content: 'ordinary turn 1' },
      { content: 'ordinary turn 2' },
      true,
    )).toBe(false);
    expect(shouldStopPendingBatch(
      { content: 'ordinary turn 1' },
      { content: 'scheduled follow-up', queueAfterActiveTurn: true },
      true,
    )).toBe(true);
    expect(shouldStopPendingBatch({ content: 'user 1' }, { content: 'user 2' })).toBe(false);
  });

  it('does not cross an unresolved durable boundary on a screen-idle edge', () => {
    expect(pendingInputMayFlush(true)).toBe(false);
    expect(pendingInputMayFlush(false)).toBe(true);
  });

  it('only lets the exact current attempt release the durable queue', () => {
    const current = { turnId: 'delivery', dispatchAttempt: 2 };
    expect(terminalReleasesDurableTurn(current, { turnId: 'delivery', dispatchAttempt: 1 })).toBe(false);
    expect(terminalReleasesDurableTurn(current, { turnId: 'other', dispatchAttempt: 2 })).toBe(false);
    expect(terminalReleasesDurableTurn(current, { turnId: 'delivery', dispatchAttempt: 2 })).toBe(true);
  });

  it('never merges structured Codex App turns because context is per-message', () => {
    const pending = [{
      content: 'legacy-1',
      turnId: 't1',
      codexAppInput: { text: 'clean-1' },
    }];
    const next = {
      content: 'legacy-2',
      turnId: 't2',
      codexAppInput: { text: 'clean-2' },
    };
    expect(mergeQueuedCliInput(pending, next)).toBe(false);
    expect(pending).toHaveLength(1);
    expect(pending[0].codexAppInput.text).toBe('clean-1');
  });

  it('never merges a clean sidecar across a durable or explicit-IM boundary', () => {
    const cleanDurable = [{
      content: 'legacy delivery',
      turnId: 'delivery',
      dispatchAttempt: 2,
      codexAppInput: { text: 'external event' },
    }];
    expect(mergeQueuedCliInput(cleanDurable, {
      content: 'legacy IM',
      turnId: 'im-1',
      codexAppInput: { text: 'human follow-up' },
    })).toBe(false);
    expect(cleanDurable).toEqual([{
      content: 'legacy delivery',
      turnId: 'delivery',
      dispatchAttempt: 2,
      codexAppInput: { text: 'external event' },
    }]);

    const cleanIm = [{
      content: 'legacy IM',
      turnId: 'im-1',
      vcMeetingImTurnOrigin: imOrigin,
      codexAppInput: { text: 'human follow-up' },
    }];
    expect(mergeQueuedCliInput(cleanIm, {
      content: 'legacy delivery',
      turnId: 'delivery',
      dispatchAttempt: 3,
      codexAppInput: { text: 'external event' },
    })).toBe(false);
    expect(cleanIm).toEqual([{
      content: 'legacy IM',
      turnId: 'im-1',
      vcMeetingImTurnOrigin: imOrigin,
      codexAppInput: { text: 'human follow-up' },
    }]);
  });

  it('never merges when only one side carries a clean sidecar', () => {
    const structuredTail = [{
      content: 'legacy-1',
      turnId: 't1',
      codexAppInput: { text: 'clean-1' },
    }];
    expect(mergeQueuedCliInput(structuredTail, {
      content: 'legacy-2',
      turnId: 't2',
    })).toBe(false);
    expect(structuredTail).toEqual([{
      content: 'legacy-1',
      turnId: 't1',
      codexAppInput: { text: 'clean-1' },
    }]);

    const ordinaryTail = [{ content: 'legacy-1', turnId: 't1' }];
    expect(mergeQueuedCliInput(ordinaryTail, {
      content: 'legacy-2',
      turnId: 't2',
      codexAppInput: { text: 'clean-2' },
    })).toBe(false);
    expect(ordinaryTail).toEqual([{ content: 'legacy-1', turnId: 't1' }]);
  });
});

describe('resetPreservingPendingCliInputs', () => {
  it('restores unwritten prompts after a reset clears the live queue', () => {
    const pending = [
      { content: 'initial hello', turnId: 't1' },
      { content: 'follow-up', turnId: 't2' },
    ];

    resetPreservingPendingCliInputs(pending, () => {
      pending.length = 0;
    });

    expect(pending).toEqual([
      { content: 'initial hello', turnId: 't1' },
      { content: 'follow-up', turnId: 't2' },
    ]);
  });

  it('keeps the snapshot ahead of items produced during reset and restores on throw', () => {
    const pending = [{ content: 'queued' }];

    expect(() => resetPreservingPendingCliInputs(pending, () => {
      pending.push({ content: 'reset-added' });
      throw new Error('reset failed');
    })).toThrow('reset failed');

    expect(pending.map(item => item.content)).toEqual(['queued', 'reset-added']);
  });
});

it('keeps collaborative messages separate even from the same sender', () => {
  const trustedCaller = { requestUserOpenId: 'ou_a', requestLarkAppId: 'app', senderType: 'user' as const };
  for (const flags of [[true, false], [false, true], [true, true]]) {
    const tail = { content: 'first', turnId: 'a', trustedCaller,
      ...(flags[0] ? { queueAfterActiveTurn: true as const } : {}) };
    const next = { content: 'second', turnId: 'b', trustedCaller,
      ...(flags[1] ? { queueAfterActiveTurn: true as const } : {}) };
    expect(mergeQueuedCliInput([tail], next)).toBe(false);
    expect(tail.content).toBe('first');
    expect(tail.turnId).toBe('a');
  }
});

describe('automatic schedule enqueue coalescing', () => {
  const caller = { requestUserOpenId: 'ou_owner', requestLarkAppId: 'app', senderType: 'user' as const, source: 'schedule_creator' as const };
  const item = (n: number, trigger: 'scheduler' | 'dashboard' = 'scheduler', taskId = 'a1b2c3d4') => {
    const turnId = `schedule:${taskId}:${n.toString(16).padStart(8, '0')}-1234-1234-1234-123456789abc`;
    return { turnId, content: `complete envelope ${n}`, queueAfterActiveTurn: true as const,
      trustedCaller: { ...caller, taskId }, replyTurnId: `reply-${n}`,
      scheduledRun: { taskId, runId: `run-${n}`, turnId, trigger } };
  };
  const sender = (scope: Record<string, any>) => loadWorkerFunction<any>('sendToPty', {
    rememberTurnLinkRefMode: () => {}, inputForcesSerialTurn, activeTurnAuthority: new ActiveTurnAuthority(),
    traexAutoModelRuntimeEligible: () => false, log: () => {}, ...scope,
  });

  it.each(['materializing', 'restarting', 'busy'])('preserves distinct scheduled runs in FIFO order and deduplicates exact duplicate copies while %s', stage => {
    const pendingMessages: any[] = [];
    const rejected: any[] = [];
    const scope = { pendingMessages, send: (msg: any) => rejected.push(msg),
      initPromptMaterialized: stage !== 'materializing', cliRestartInProgress: stage === 'restarting',
      backend: {}, cliAdapter: { mergeQueuedInput: true },
      freshnessInputQueue: { enqueueNormal: (next: any) => pendingMessages.push(next) },
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: false }), pendingInputAllowsTypeAhead,
      activeTurnBlocks: () => false, directRpcTurnBlocksTypeAhead: () => false, programStatusBlockedHoldsTypeAhead: () => false,
      shouldWriteNow: () => false, shouldHoldCodexRunnerInput: () => false, cliName: () => 'codex',
      scheduleBusyPatternIdleProbe: () => {}, sessionRenameInFlight: () => false,
      flushPending: () => {}, hasStructuredLifecycleBlock: () => false,
      mergeQueuedCliInput, preemptActiveTurnForNewMessage: () => false,
    };
    const sendToPty = sender(scope);
    const old = item(1); const latest = item(2); const dupOld = { ...old, content: 'duplicate copy' };
    sendToPty(old.content, old.turnId, old);
    sendToPty(latest.content, latest.turnId, latest);
    sendToPty(dupOld.content, dupOld.turnId, dupOld);
    expect(pendingMessages.map(x => x.turnId)).toEqual([old.turnId, latest.turnId]);
    expect(pendingMessages[0].content).toBe(old.content);
    expect(pendingMessages[1].content).toBe(latest.content);
    expect(rejected).toEqual([]);
  });

  it('logs a flush request, not a PTY write, while the new input is still queued behind a schedule', () => {
    const pendingMessages: any[] = [item(1)];
    const logs: string[] = [];
    const flushPending = vi.fn();
    const sendToPty = sender({
      pendingMessages, initPromptMaterialized: true, backend: {}, cliAdapter: {},
      freshnessInputQueue: { enqueueNormal: (next: any) => pendingMessages.push(next) },
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: true }), pendingInputAllowsTypeAhead,
      activeTurnBlocks: () => false, directRpcTurnBlocksTypeAhead: () => false,
      programStatusBlockedHoldsTypeAhead: () => false,
      shouldWriteNow, isPromptReady: false, isFlushing: false, awaitingFirstPrompt: false,
      commandLineWritesPending: 0, piSubmitReadyGate: { shouldHold: () => false },
      shouldHoldCodexRunnerInput: () => false, sessionRenameInFlight: () => false,
      recoverSessionRenameAfterPersistentReattach: () => false,
      preemptActiveTurnForNewMessage: () => false, flushPending,
      log: (line: string) => logs.push(line), cliName: () => 'Claude',
      send: vi.fn(),
    });

    expect(sendToPty('live human follow-up', 'om_human', {
      trustedCaller: { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' },
    })).toBe(true);
    expect(flushPending).toHaveBeenCalledOnce();
    expect(pendingMessages).toHaveLength(2);
    expect(logs).toEqual([expect.stringContaining('Flush requested for queued message (2 pending)')]);
    expect(logs.some(line => line.startsWith('Writing to PTY:'))).toBe(false);
  });

  it('preserves ordinary messages, distinct scheduled runs, dashboard/manual turns, other tasks and recovery continuations in FIFO order', () => {
    const pendingMessages: any[] = [];
    const sendToPty = sender({ pendingMessages, initPromptMaterialized: false, send: vi.fn() });
    const old = item(1); const manual = item(2, 'dashboard'); const other = item(3, 'scheduler', 'bbbbbbbb');
    const recovery = { ...item(4), trustedCaller: { ...caller, source: 'failed_turn_recovery' as const } };
    sendToPty(old.content, old.turnId, old);
    sendToPty('human message', 'om_human');
    const unknownManual = { ...item(6), scheduledRun: { ...item(6).scheduledRun, trigger: undefined } };
    for (const next of [manual, other, recovery, unknownManual, item(5)]) sendToPty(next.content, next.turnId, next);
    expect(pendingMessages.map(x => x.turnId)).toEqual([old.turnId, 'om_human', manual.turnId, other.turnId, recovery.turnId, unknownManual.turnId, item(5).turnId]);
    expect(pendingMessages.map(x => x.content)).toEqual([old.content, 'human message', manual.content, other.content, recovery.content, unknownManual.content, item(5).content]);
  });

  it('keeps host-marked ordinary recovery out of automatic tick coalescing and quota classification', () => {
    const originalTurn = item(0).turnId;
    const recovery = { ...item(1), content: '[BOTMUX_RECOVERY] continue from checkpoint',
      scheduledRun: { ...item(1).scheduledRun, recoveryOfTurnId: originalTurn } };
    const newerTick = item(2);
    const pending = [recovery, newerTick];
    expect(automaticScheduledInputTask(recovery)).toBeUndefined();
    expect(coalesceAutomaticScheduledInputs(pending)).toEqual([]);
    expect(pending).toEqual([recovery, newerTick]);
  });
});
