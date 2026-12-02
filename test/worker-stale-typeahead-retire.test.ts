/**
 * TEMPORARY (fork-only) regression for retireExpiredTypeAheadAttributions.
 *
 * Live incident shape: Claude folded several type-ahead
 * inputs into its running turn, the bridge did not match them, their marks
 * expired and the worker's queuedTypeAheadTurns records stayed. Prompt-ready
 * promoted one to the active turn; a plugin start proposal (queueAfterActiveTurn)
 * then waited for it on an idle CLI and every later Feishu message queued behind.
 */
import { describe, expect, it, vi } from 'vitest';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { pendingInputAllowsTypeAhead, pendingInputMayFlush, promoteInteractiveInputPastSchedules } from '../src/utils/pending-input-queue.js';
import { programStatusBlockHoldsTypeAhead } from '../src/core/program-status-gate.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const caller = { requestUserOpenId: 'owner', requestLarkAppId: 'app', senderType: 'user' as const };

function harness(opts: { transcriptTurn?: 'open' | 'closed'; promoted?: boolean } = {}) {
  const authority = new ActiveTurnAuthority();
  authority.reserve({ turnId: 'stale-A', caller });
  authority.markStarted({ turnId: 'stale-A', caller });
  const scope: Record<string, any> = {
    isPromptReady: true, isFlushing: false, durableTurnInFlight: false,
    cliSpawnGeneration: 1, staleClaudeSerialEnqueuedAt: new WeakMap(),
    lastInitConfig: { cliId: 'claude-code' }, effectiveBackendType: 'tmux',
    activeTurnAuthority: authority,
    currentBotmuxTurnId: 'stale-A', currentBotmuxDispatchAttempt: undefined,
    currentTurnSteerPromoted: opts.promoted ?? true,
    bridgeJsonlPath: '/transcripts/session.jsonl',
    claudeTranscriptLatestTurnState: vi.fn(() => opts.transcriptTurn ?? 'closed'),
    queuedTypeAheadTurns: [{ turnId: 'stale-B' }, { turnId: 'consumed-C', inputConsumed: true }],
    sessionId: 'session',
    emittedTurnTerminals: { statusOf: () => undefined },
    send: vi.fn(), markTurnRetired: vi.fn(), writeCliPidMarker: vi.fn(),
    pendingMessages: [
      { turnId: 'trg_proposal_reaction', content: 'reaction event', queueAfterActiveTurn: true, trustedCaller: caller },
      { turnId: 'om_human', content: 'are you there?', trustedCaller: caller },
    ],
    pendingRawInputs: [], pendingAdoptMessages: [], pendingSessionRename: null,
    pendingInjections: [], commandLineWritesPending: 0,
    isCodexAppCliId: (id: string) => id === 'codex-app',
    isRemoteBackendType: () => false,
    hasStructuredLifecycleBlock: () => false,
    directRpcTurnBlocksTypeAhead: () => false,
    bridgeHeadTurnAwaitingTerminal: () => false,
    crossPrincipalIsolationOn: () => false,
    codexModelMigrationCheckNeeded: () => false,
    idleDetector: { isStartupPending: () => false, programStatusHeldBusy: () => false, adoptPromptReady: vi.fn() },
    shouldHoldCodexRunnerInput: () => false,
    backend: {}, cliAdapter: { busyPattern: /esc to interrupt/m },
    backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    captureBackendScreen: vi.fn(() => '────────\n❯\n────────'),
    detectCliStartupBlocker: () => null, busyProbeRegion,
    currentInputDeliveryQuarantine: () => false,
    nativeSessionForkPending: () => false,
    holdForNativeSessionFork: () => false,
    bridgeQueue: { cliQueueDrained: () => {} },
    currentCodexObservedPid: () => {},
    hasPendingInputForFlush: () => scope.pendingMessages.length > 0,
    resetTraexAutoModelBeforePendingTurn: () => false,
    sessionRenameInFlight: () => false,
    shouldDeferUserFlush: () => false,
    refreshHookReviewInputHold: () => {},
    hookReviewHoldsQueuedWrite: () => false,
    pendingInputMayFlush, pendingInputAllowsTypeAhead, promoteInteractiveInputPastSchedules, programStatusBlockHoldsTypeAhead,
    rpcLifecycleFailClosedOwners: new Set(),
    probeStartupBlocker: () => false,
    readyGate: { shouldHold: () => false },
    codexBridgeFallbackActive: () => false,
    runtimePtyInputPolicy: () => ({ supportsTypeAhead: true, allowBackToBackWrites: true }),
    CodexAppFlushPromptReplay: class { consumeAfterFlush() { return false; } },
    bareShellChecked: true,
    firstWriteMayProceed: () => true,
    hasRunStartupCommands: true,
    traexAutoModelRuntimeEligible: () => false,
    requestScheduledWriteAdmission: vi.fn(async () => 'allow'),
    scheduledAdmissionWasLiteralInvalidated: () => false,
    cancelScheduledAdmissionRetry: () => {},
    beginCliWriteCycle: vi.fn(() => { scope.isPromptReady = false; }),
    log: vi.fn(),
  };
  // The real release path is exercised for its authority effect; its
  // sandbox/background bookkeeping is out of scope here.
  scope.releaseActiveTurnAuthority = vi.fn((reason: string, exact?: { turnId: string; dispatchAttempt?: number }) => {
    const released = exact ? authority.releaseExact(exact) : authority.clear();
    if (released) scope.log(`Released active turn authority ${released.turnId} (${reason})`);
    return !!released;
  });
  scope.turnAuthorityIdentity = loadWorkerFunction('turnAuthorityIdentity', scope);
  scope.activeTurnBlocks = loadWorkerFunction('activeTurnBlocks', scope);
  scope.programStatusBlockedHoldsTypeAhead = loadWorkerFunction('programStatusBlockedHoldsTypeAhead', scope);
  scope.promotePendingHumanInterruption = loadWorkerFunction('promotePendingHumanInterruption', scope);
  scope.turnTerminalEmitted = loadWorkerFunction('turnTerminalEmitted', scope);
  scope.dropQueuedTurnRecord = loadWorkerFunction('dropQueuedTurnRecord', scope);
  scope.flushPending = loadWorkerFunction('flushPending', scope);
  scope.restoreClaudeReadinessAfterExpiredTypeAhead = loadWorkerFunction('restoreClaudeReadinessAfterExpiredTypeAhead', scope);
  scope.retryClaudeReadinessAfterExpiredTypeAhead = loadWorkerFunction('retryClaudeReadinessAfterExpiredTypeAhead', scope);
  scope.retireExpiredTypeAheadAttributions = loadWorkerFunction('retireExpiredTypeAheadAttributions', scope);
  scope.freshnessInputQueue = { takeNormal: vi.fn(() => { scope.pendingMessages.shift(); return undefined; }) };
  return scope;
}

describe('expired Claude bridge marks retire stale type-ahead attributions (fork, temporary)', () => {
  it('reproduces the stall: a serial head behind a promoted stale turn never dequeues', async () => {
    const h = harness();
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual(['trg_proposal_reaction', 'om_human']);
  });

  it('releases the promoted turn when its mark expires on an idle transcript, and the serial head goes first', async () => {
    const h = harness();
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    expect(h.releaseActiveTurnAuthority).toHaveBeenCalledWith('stale_type_ahead_expired', { turnId: 'stale-A' });
    expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledTimes(1);
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual(['om_human']);
  });

  it('re-drives a serial head after a no-write flush consumed the last idle edge', async () => {
    const h = harness();
    await h.flushPending();
    expect(h.isPromptReady).toBe(false);
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();

    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    // releaseActiveTurnAuthority queues this retry in production. No new idle edge.
    await h.flushPending();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
    expect(h.pendingMessages.map((m: any) => m.turnId)).toEqual(['om_human']);
  });

  it('the bridge poll drains the same schedule after a transient guard and preserves its Feishu successor', async () => {
    const h = harness();
    const schedule = h.pendingMessages[0];
    const scheduleId = 'schedule:follow_up:00000000-0000-0000-0000-000000000001';
    schedule.turnId = scheduleId;
    h.staleClaudeSerialEnqueuedAt.set(schedule, Date.now() - 20_000);
    const taken: string[] = [];
    h.freshnessInputQueue.takeNormal.mockImplementation(() => {
      taken.push(h.pendingMessages.shift().turnId);
      return undefined;
    });
    await h.flushPending();
    h.cliSubmissionInFlight = {};
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    await h.flushPending();  // The release's ordinary flush cannot restore readiness.
    await h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(taken).toEqual([]);
    expect(h.log.mock.calls.filter(([line]: [string]) => line.includes('Claude serial head waiting'))).toEqual([
      [expect.stringMatching(new RegExp(`turnId=${scheduleId} ageMs=\\d+ guard=write-in-progress`))],
    ]);

    h.cliSubmissionInFlight = null;
    await h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(taken).toEqual([scheduleId]);
    expect(h.requestScheduledWriteAdmission).toHaveBeenCalledExactlyOnceWith(schedule);
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(taken).toEqual([scheduleId]);  // Poll owns only the original head.
    h.isPromptReady = true;  // Ordinary terminal edge from the recovered schedule.
    await h.flushPending();
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(taken).toEqual([scheduleId, 'om_human']);
  });

  it('retries the same head when a guarded flush wrote nothing', async () => {
    const h = harness();
    await h.flushPending();
    h.readyGate.shouldHold = () => true;
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    await h.flushPending();
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();

    h.readyGate.shouldHold = () => false;
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledOnce();
  });

  it.each(['busy', 'startup', 'durable', 'generation'])('respects %s during the retry', async (guard) => {
    const h = harness();
    await h.flushPending();
    h.backendScreenEvidenceIsAuthoritativeForMutation = () => false;
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    h.backendScreenEvidenceIsAuthoritativeForMutation = () => true;
    if (guard === 'busy') h.idleDetector.programStatusHeldBusy = () => true;
    if (guard === 'startup') h.detectCliStartupBlocker = () => ({ kind: 'startup-dialog' });
    if (guard === 'durable') h.durableTurnInFlight = true;
    if (guard === 'generation') h.cliSpawnGeneration++;
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    expect(h.idleDetector.adoptPromptReady).not.toHaveBeenCalled();

    h.idleDetector.programStatusHeldBusy = () => false;
    h.detectCliStartupBlocker = () => null;
    h.durableTurnInFlight = false;
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    // Startup is transient. Busy/durable turns and replacement generations
    // own their own readiness path.
    expect(h.freshnessInputQueue.takeNormal).toHaveBeenCalledTimes(guard === 'startup' ? 1 : 0);
  });

  it('does not arm the retry for a durable serial head', async () => {
    const h = harness();
    await h.flushPending();
    h.pendingMessages[0].dispatchAttempt = 3;
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    h.retryClaudeReadinessAfterExpiredTypeAhead();
    expect(h.staleClaudeReadinessWait).toBeUndefined();
    expect(h.idleDetector.adoptPromptReady).not.toHaveBeenCalled();
  });

  it.each(['❯ parked draft', '❯\n⏵⏵ bypass permissions on · esc to interrupt', ''])(
    'keeps a serial head queued without an idle composer on screen (%j)', async (screen) => {
      const h = harness();
      await h.flushPending();
      h.captureBackendScreen.mockReturnValue(screen);

      h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
      await h.flushPending();
      expect(h.activeTurnAuthority.snapshot()).toBeUndefined();
      expect(h.idleDetector.adoptPromptReady).not.toHaveBeenCalled();
      expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
    },
  );

  it('does not restore readiness when new native work opens during the screen read', async () => {
    const h = harness();
    await h.flushPending();
    h.claudeTranscriptLatestTurnState.mockReturnValueOnce('closed').mockReturnValue('open');

    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    await h.flushPending();
    expect(h.idleDetector.adoptPromptReady).not.toHaveBeenCalled();
    expect(h.freshnessInputQueue.takeNormal).not.toHaveBeenCalled();
  });

  it('retires a queued record whose mark expired, so prompt-ready cannot promote it later', () => {
    const h = harness();
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-B' }]);
    expect(h.queuedTypeAheadTurns.map((q: any) => q.turnId)).toEqual(['consumed-C']);
    expect(h.send).toHaveBeenCalledWith({ type: 'type_ahead_turn_dropped', turnId: 'stale-B' });
    expect(h.markTurnRetired).toHaveBeenCalledWith('stale-B');
    expect(h.writeCliPidMarker).toHaveBeenCalledOnce();
    // Not the active turn: authority untouched.
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('stale-A');
  });

  it('keeps a record whose native consumption is already proven', () => {
    const h = harness();
    h.retireExpiredTypeAheadAttributions([{ turnId: 'consumed-C' }]);
    expect(h.queuedTypeAheadTurns.map((q: any) => q.turnId)).toEqual(['stale-B', 'consumed-C']);
    expect(h.writeCliPidMarker).not.toHaveBeenCalled();
  });

  it('keeps the authority while the transcript shows an open turn (Claude may be running it)', () => {
    const h = harness({ transcriptTurn: 'open' });
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
    expect(h.activeTurnAuthority.snapshot()?.turnId).toBe('stale-A');
  });

  it('does not release a turn that owns the CLI by its own write rather than by promotion', () => {
    const h = harness({ promoted: false });
    h.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }]);
    expect(h.releaseActiveTurnAuthority).not.toHaveBeenCalled();
  });

  it('leaves durable attempts and non-Claude CLIs to their own paths', () => {
    const durable = harness();
    durable.queuedTypeAheadTurns = [{ turnId: 'stale-B', dispatchAttempt: 2 }];
    durable.retireExpiredTypeAheadAttributions([{ turnId: 'stale-B', dispatchAttempt: 2 }]);
    expect(durable.queuedTypeAheadTurns).toHaveLength(1);

    const codex = harness();
    codex.lastInitConfig = { cliId: 'codex' };
    codex.retireExpiredTypeAheadAttributions([{ turnId: 'stale-A' }, { turnId: 'stale-B' }]);
    expect(codex.queuedTypeAheadTurns).toHaveLength(2);
    expect(codex.releaseActiveTurnAuthority).not.toHaveBeenCalled();
  });
});
