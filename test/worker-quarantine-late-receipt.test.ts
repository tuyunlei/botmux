import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { createQueuedActivationReceiptObserver } from '../src/services/queued-activation-receipts.js';
import { inputDeliveryObservedSessionIdAtSpawn } from '../src/services/input-delivery-evidence.js';
import type { SubmitRecheckResult } from '../src/adapters/cli/types.js';
import { isAntigravityIdleComposerScreen } from '../src/adapters/cli/antigravity.js';
import { doubaoScreenShowsNoPendingInput } from '../src/adapters/cli/doubao-screen.js';
import {
  claudeComposerHoldsInput,
  decideSessionStartGatedSubmitWarning,
  diagnoseBackendSubmitFailure,
  shouldWaitThroughBusyTurn,
} from '../src/services/submit-failure-diagnosis.js';
import { classifyStuckPage } from '../src/utils/stuck-detector.js';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.useRealTimers(); });

function harness() {
  vi.useFakeTimers(); vi.setSystemTime(0);
  const h = workerSubmitHarness();
  const { scope } = h;
  const recheck = vi.fn<() => Promise<SubmitRecheckResult>>(async () => false);
  Object.assign(scope, {
    inputDeliveryQuarantine: null,
    lastInitConfig: { cliId: 'traex', cliSessionId: 'owned-session' },
    inputDeliveryObservedCliSessionId: 'owned-session',
    deferTurnInputCommitUntilSubmission: () => false,
    maybeQueuePostSubmitNativeSessionTitle: () => false,
    createQueuedActivationReceiptObserver,
    structuredTurnsWithSubmitNotice: new Set(),
    bridgeQueue: { dropPendingTurn: () => null },
    emitReadyCodexTurns: vi.fn(),
    submitActivityEvidenceSince: () => undefined,
    effectiveBackendType: 'pty', lastPtyActivityAtMs: 0,
    captureBackendScreen: () => '❯ [Pasted text #1]',
    diagnoseBackendSubmitFailure: () => ({ reason: 'draft_parked', evidence: 'screen' }),
    shouldWaitThroughBusyTurn: () => false,
    armPostTerminalInputFence: vi.fn(),
    idleDetector: { isStartupPending: () => false, programStatusHeldWorking: () => false, fireIdle: vi.fn() },
  });
  scope.cliAdapter.quarantineUnconfirmedSubmits = true;
  scope.cliAdapter.writeInput = vi.fn(async () => ({ submitted: false, recheck }));
  for (const name of ['currentInputDeliveryQuarantine', 'armInputDeliveryQuarantine',
    'releaseInputDeliveryQuarantine', 'releaseInputDeliveryQuarantineForStructuredTerminal', 'dropFailedBridgeMark']) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  scope.flushPending = h.flush;
  cleanups.push(() => { h.submitFailureChains.clear(); scope.inputDeliveryQuarantine?.cancelReceipt?.(); });
  return { ...h, recheck };
}

async function warnAndDrop(h: ReturnType<typeof harness>) {
  await h.flush();
  expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
  expect(h.scope.inputDeliveryQuarantine.draftContent).toBe('payload');
  await vi.advanceTimersByTimeAsync(40_000);
  expect(h.queue.hasPendingTurn('delivery', 1)).toBe(false);
  expect(h.scope.emitTurnTerminal).toHaveBeenCalledWith('delivery', 'failed', 'submit_unconfirmed', 1);
  expect(h.submitFailureChains.size()).toBe(0);
  h.scope.pendingMessages.push({ turnId: 'successor', dispatchAttempt: 2, content: 'next input' });
  await h.flush();
  expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
}

describe('quarantine receipt outlives bounded warning and bridge attribution', () => {
  it('propagates the paste-unconfirmed marker from flushPending', async () => {
    const h = harness();
    h.scope.cliAdapter.writeInput = vi.fn(async () => ({
      submitted: false,
      pasteUnconfirmed: true,
      recheck: h.recheck,
    }));

    await h.flush();

    expect(h.scope.inputDeliveryQuarantine).toMatchObject({ pasteUnconfirmed: true });
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  });

  it.each(['backend', 'generation', 'restart', 'replacement', 'native-session'] as const)(
    'does not release on empty screens when %s changes during an awaited missing receipt', async change => {
      const h = harness();
      await warnAndDrop(h);
      h.scope.backendScreenEvidenceIsAuthoritativeForMutation = () => true;
      h.scope.cliAdapter.screenShowsNoPendingInput = () => true;
      await vi.advanceTimersByTimeAsync(20_000);
      let resolve!: (result: SubmitRecheckResult) => void;
      h.recheck.mockImplementation(() => new Promise(done => { resolve = done; }));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(resolve).toBeTypeOf('function');
      const original = h.scope.inputDeliveryQuarantine;
      if (change === 'backend') h.scope.backend = {};
      if (change === 'generation') h.scope.cliSpawnGeneration++;
      if (change === 'restart') h.scope.cliRestartInProgress = true;
      if (change === 'replacement') h.scope.inputDeliveryQuarantine = { ...original, dispatchAttempt: 2 };
      if (change === 'native-session') h.scope.inputDeliveryObservedCliSessionId = 'new-session';
      const current = h.scope.inputDeliveryQuarantine;
      resolve(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.scope.inputDeliveryQuarantine).toBe(current);
      expect(h.scope.armPostTerminalInputFence).not.toHaveBeenCalled();
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    },
  );

  it('releases a no-recheck Doubao exception after two empty screens and redrives the successor', async () => {
    const h = harness();
    const empty = `────────────────────────────────────────\n❯  Ask Doubao to do anything\n────────────────────────────────────────`;
    Object.assign(h.scope, {
      lastInitConfig: { cliId: 'doubao' },
      effectiveBackendType: 'tmux',
      captureBackendScreen: () => empty,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    });
    h.scope.cliAdapter.screenShowsNoPendingInput = doubaoScreenShowsNoPendingInput;
    h.scope.cliAdapter.writeInput = vi.fn()
      .mockRejectedValueOnce(new Error('assignment vanished during capture'))
      .mockResolvedValue({ submitted: true });

    await h.flush();
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.scope.inputDeliveryQuarantine.cancelReceipt).toBeTypeOf('function');
    h.scope.pendingMessages.push({ turnId: 'successor', dispatchAttempt: 2, content: 'next input' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('next input');
  });

  it('keeps the parked draft and exact bridge quarantine alongside its late receipt observer', async () => {
    const h = harness();
    h.queue.mark('parked', 'original draft', 0);
    const quarantine = h.scope.armInputDeliveryQuarantine(
      h.scope.backend, { turnId: 'parked' }, 'original draft', h.recheck,
    );
    expect(quarantine.draftContent).toBe('original draft');
    expect(quarantine.cancelReceipt).toBeTypeOf('function');
    expect(h.queue.peek()[0]?.inputDeliveryQuarantined).toBe(true);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    h.scope.releaseInputDeliveryQuarantine(quarantine, 'exact submit proof');
    expect(h.queue.peek()[0]?.inputDeliveryQuarantined).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.recheck).not.toHaveBeenCalled();
  });

  it('retires revived attribution when two empty screens prove the parked draft is gone', async () => {
    const h = harness();
    h.scope.pendingMessages.splice(0);
    Object.assign(h.scope, {
      captureBackendScreen: () => 'empty idle composer',
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
    });
    h.scope.cliAdapter.screenShowsNoPendingInput = () => true;
    const q = h.queue;
    q.setLocalTurns(true, 0);
    q.setWholeInputPassing(true);
    q.mark('om_old', '继续', 0);
    q.mark('om_other', 'different input', 100);
    q.ingest([{ uuid: 'user-other', timestampMs: 200, kind: 'user', text: 'different input' }]);
    expect(q.peek().find(turn => turn.turnId === 'om_old')?.passedBySuccessor).toBe(true);
    q.ingest([{ uuid: 'final-other', timestampMs: 300, kind: 'assistant_final', text: 'other answer' }]);
    expect(q.drainEmittable().map(turn => turn.turnId)).toEqual(['om_other']);

    h.scope.armInputDeliveryQuarantine(h.scope.backend, { turnId: 'om_old' }, '继续');
    expect(q.peek().find(turn => turn.turnId === 'om_old')).toMatchObject({
      passedBySuccessor: undefined, inputDeliveryQuarantined: true,
    });
    // No recheck closure: the receipt observer itself performs the two empty
    // screen checks and takes the negative (draft gone) release path.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(q.hasPendingTurn('om_old', undefined)).toBe(false);

    q.mark('om_retry', '继续', 41_000);
    q.ingest([
      { uuid: 'user-retry', timestampMs: 42_000, kind: 'user', text: '继续' },
      { uuid: 'final-retry', timestampMs: 43_000, kind: 'assistant_final', text: 'retry answer' },
    ]);
    expect(q.drainEmittable().map(turn => [turn.turnId, turn.finalText])).toEqual([
      ['om_retry', 'retry answer'],
    ]);
  });

  it('yields to a retained bridge mark while it is live, then takes over after the mark drops', async () => {
    const h = harness();
    // Stop the harness's own flush from arming the built-in 'delivery' turn, so
    // this case drives the quarantine manually and isolates the observer yield.
    h.scope.pendingMessages.splice(0);
    // Ordinary traex input: the master-side retained-mark path keeps the exact
    // bridge turn and the quarantine flag. The late-receipt observer must not
    // race that live attribution, even when an owned receipt is already visible.
    h.queue.mark('parked', 'original draft', 0);
    const quarantine = h.scope.armInputDeliveryQuarantine(
      h.scope.backend, { turnId: 'parked' }, 'original draft', h.recheck,
    );
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'owned-session' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.queue.hasPendingTurn('parked', undefined)).toBe(true);
    expect(h.scope.inputDeliveryQuarantine).toBe(quarantine);
    // The yield guard short-circuits before the read-only recheck closure runs.
    expect(h.recheck).not.toHaveBeenCalled();
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();

    // Durable path: the bounded failure terminal drops the mark, after which the
    // same observer is the only remaining recovery path and may release.
    h.queue.dropPendingTurn('parked', undefined);
    expect(h.queue.hasPendingTurn('parked', undefined)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    // Now the observer runs the read-only recheck and releases via the composer
    // fence, without touching the original parked draft.
    expect(h.recheck).toHaveBeenCalledTimes(1);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.armPostTerminalInputFence).toHaveBeenCalledTimes(1);
    expect(h.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  });

  it('also recovers when attribution expiry wins the race against the warning callback', async () => {
    const h = harness();
    await h.flush();
    vi.setSystemTime(31_000);
    expect(h.queue.pruneExpiredPreStartHeads().map(turn => turn.turnId)).toEqual(['delivery']);
    h.scope.pendingMessages.push({ turnId: 'successor', dispatchAttempt: 2, content: 'next input' });
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'owned-session' });
    h.scope.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('next input');
    expect(h.scope.emitTurnTerminal).not.toHaveBeenCalled();
  });

  it('recovers an owned late receipt after the mark was dropped, without replaying the original input', async () => {
    const h = harness();
    await warnAndDrop(h);
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'owned-session' });
    h.scope.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.armPostTerminalInputFence).toHaveBeenCalledTimes(1);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('next input');
    expect(h.queue.hasPendingTurn('delivery', 1)).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.emitTurnTerminal).toHaveBeenCalledTimes(1);
  });

  it('ignores same-text unowned receipts, unrelated terminals and screen-idle without recovery evidence', async () => {
    const h = harness(); await warnAndDrop(h);
    const original = h.scope.inputDeliveryQuarantine;
    h.recheck.mockResolvedValue({ submitted: true, cliSessionId: 'foreign-session' });
    h.scope.releaseInputDeliveryQuarantineForStructuredTerminal('unrelated', 1);
    h.scope.releaseInputDeliveryQuarantineForStructuredTerminal('delivery', 2);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(h.scope.inputDeliveryQuarantine).toBe(original);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    // Even a process-owned record cannot switch the quarantined native thread.
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'different-owned-session' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBe(original);
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'owned-session' });
    h.scope.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
  });

  it('with no known native session id, only a positively owned receipt can release the quarantine', async () => {
    const h = harness();
    // Fresh session: the native session id is learned only after the first
    // owned receipt, so at arm time there is no expected id to bind against.
    h.scope.lastInitConfig = { cliId: 'traex' };
    h.scope.inputDeliveryObservedCliSessionId = undefined;
    await warnAndDrop(h);
    const original = h.scope.inputDeliveryQuarantine;
    // A sibling's same-text history line: the traex recheck can prove submit
    // but not ownership, and returns no session id. With no expected id to
    // match, ownershipProven is the ONLY guard against a false release.
    h.recheck.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).toBe(original);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    // An unowned candidate id is equally insufficient without an expected id.
    h.recheck.mockResolvedValue({ submitted: true, cliSessionId: 'sibling-session' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBe(original);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    // The first positively owned receipt (freshly learned id) unlocks the queue.
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'freshly-learned-sid' });
    h.scope.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.armPostTerminalInputFence).toHaveBeenCalledTimes(1);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('next input');
  });

  it.each([
    { scenario: 'fresh demotion', reattach: false, effectiveResumeTarget: undefined, effectiveResume: false },
    { scenario: 'persistent reattach', reattach: true, effectiveResumeTarget: 'retired-resume-target', effectiveResume: true },
  ])('uses the learned live identity after $scenario', async ({ reattach, effectiveResumeTarget, effectiveResume }) => {
    const h = harness();
    h.scope.lastInitConfig = { cliId: 'traex', cliSessionId: 'retired-resume-target' };
    h.scope.inputDeliveryObservedCliSessionId = inputDeliveryObservedSessionIdAtSpawn(reattach, effectiveResumeTarget);
    h.scope.lastSpawnEffectiveResume = effectiveResume;
    h.scope.lastSpawnEffectiveCliSessionId = effectiveResumeTarget;
    await warnAndDrop(h);
    // The independent PID watcher learns the live identity while quarantined;
    // the retired init object remains untouched for ordinary resume semantics.
    h.scope.inputDeliveryObservedCliSessionId = 'fresh-native-session';
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'fresh-native-session' });
    h.scope.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.lastInitConfig.cliSessionId).toBe('retired-resume-target');
  });

  it('with no known native session id, an owned receipt without a session id cannot release', async () => {
    const h = harness();
    h.scope.lastInitConfig = { cliId: 'traex' };
    h.scope.inputDeliveryObservedCliSessionId = undefined;
    await warnAndDrop(h);
    const original = h.scope.inputDeliveryQuarantine;
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).toBe(original);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  });

  it('binds to a native session id learned while quarantined', async () => {
    const h = harness();
    h.scope.lastInitConfig = { cliId: 'traex' };
    h.scope.inputDeliveryObservedCliSessionId = undefined;
    await warnAndDrop(h);
    const original = h.scope.inputDeliveryQuarantine;
    // The binding can be learned after arm (e.g. rollout attach); from then on
    // a receipt owned by a different native session must not release the queue.
    h.scope.lastInitConfig.cliSessionId = 'learned-session';
    h.scope.inputDeliveryObservedCliSessionId = 'learned-session';
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'other-owned-session' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).toBe(original);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'learned-session' });
    h.scope.cliAdapter.writeInput.mockResolvedValue({ submitted: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('next input');
  });

  it.each(['backend', 'generation', 'restart', 'replacement', 'native-session'] as const)(
    'rejects an otherwise-valid owned receipt after %s change', async change => {
      const h = harness(); await warnAndDrop(h);
      let resolve!: (result: SubmitRecheckResult) => void;
      h.recheck.mockImplementation(() => new Promise(done => { resolve = done; }));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(resolve).toBeTypeOf('function');
      const original = h.scope.inputDeliveryQuarantine;
      if (change === 'backend') h.scope.backend = {};
      if (change === 'generation') h.scope.cliSpawnGeneration++;
      if (change === 'restart') h.scope.cliRestartInProgress = true;
      if (change === 'replacement') h.scope.inputDeliveryQuarantine = { ...original, dispatchAttempt: 2 };
      if (change === 'native-session') {
        h.scope.lastInitConfig.cliSessionId = 'new-session';
        h.scope.inputDeliveryObservedCliSessionId = 'new-session';
      }
      const current = h.scope.inputDeliveryQuarantine;
      // A receipt that passes every recheck-LAYER filter (owned, id matches the
      // arm-time session): the isCurrent fence is the only thing that may reject.
      resolve({ submitted: true, ownershipProven: true, cliSessionId: 'owned-session' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.scope.inputDeliveryQuarantine).toBe(current);
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.armPostTerminalInputFence).not.toHaveBeenCalled();
    },
  );

  it.each(['backend', 'generation', 'restart', 'replacement', 'native-session'] as const)(
    'fences an awaited receipt across %s changes', async change => {
      const h = harness(); await warnAndDrop(h);
      let resolve!: (result: SubmitRecheckResult) => void;
      h.recheck.mockImplementation(() => new Promise(done => { resolve = done; }));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(resolve).toBeTypeOf('function');
      const original = h.scope.inputDeliveryQuarantine;
      if (change === 'backend') h.scope.backend = {};
      if (change === 'generation') h.scope.cliSpawnGeneration++;
      if (change === 'restart') h.scope.cliRestartInProgress = true;
      if (change === 'replacement') h.scope.inputDeliveryQuarantine = { ...original, dispatchAttempt: 2 };
      if (change === 'native-session') {
        h.scope.lastInitConfig.cliSessionId = 'new-session';
        h.scope.inputDeliveryObservedCliSessionId = 'new-session';
      }
      const current = h.scope.inputDeliveryQuarantine;
      resolve({ submitted: true, ownershipProven: true, cliSessionId: 'old-session' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.scope.inputDeliveryQuarantine).toBe(current);
      expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
      expect(h.scope.armPostTerminalInputFence).not.toHaveBeenCalled();
      expect(h.scope.persistCliSessionId).not.toHaveBeenCalled();
    },
  );

  it('quarantines an unconfirmed Antigravity submit, holds successors without replay, and releases on owned receipt', async () => {
    const h = harness();
    const parkedScreen = '──────────\n> 停在输入框的草稿\n──────────\n? for shortcuts\n';
    Object.assign(h.scope, {
      lastInitConfig: { cliId: 'antigravity', cliSessionId: 'agy-conv-1' },
      inputDeliveryObservedCliSessionId: 'agy-conv-1',
      effectiveBackendType: 'hc',
      captureBackendScreen: () => parkedScreen,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      armAntigravityCotForTurn: vi.fn(),
      shouldPreserveAntigravitySubmittedTurn: () => false,
      applyAuthoritativeAntigravitySessionId: vi.fn(),
    });
    h.scope.cliAdapter.quarantineUnconfirmedSubmits = true;
    h.scope.cliAdapter.screenShowsNoPendingInput = isAntigravityIdleComposerScreen;
    h.scope.cliAdapter.writeInput = vi.fn()
      .mockResolvedValueOnce({ submitted: false, recheck: h.recheck })
      .mockResolvedValue({ submitted: true });

    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();

    // Successor arrives while first submit is still unconfirmed: must NOT pile into PTY or replay first.
    h.scope.pendingMessages.push({ turnId: 'successor', dispatchAttempt: 2, content: 'second message' });
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // Warning fires after recheck budget, quarantine still holds because draft is parked on screen.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // Late owned receipt proves the first input was consumed: releases quarantine and delivers successor once.
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'agy-conv-1' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('second message');
  });

  it('releases quarantine after two empty-composer rechecks even when an unattributed same-text history receipt exists', async () => {
    const h = harness();
    const errorEmptyScreen = '⚠ Individual quota reached.\nError ID: err-123\n──────────\n>\n──────────\n';
    Object.assign(h.scope, {
      lastInitConfig: { cliId: 'antigravity' },
      inputDeliveryObservedCliSessionId: undefined,
      effectiveBackendType: 'hc',
      captureBackendScreen: () => errorEmptyScreen,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      submitUnconfirmedNotice: () => 'unconfirmed',
      armAntigravityCotForTurn: vi.fn(),
      shouldPreserveAntigravitySubmittedTurn: () => false,
      applyAuthoritativeAntigravitySessionId: vi.fn(),
    });
    h.scope.pendingMessages.length = 0;
    h.scope.pendingMessages.push({ turnId: 'om_turn1', content: 'hello' });
    h.scope.cliAdapter.quarantineUnconfirmedSubmits = true;
    h.scope.cliAdapter.screenShowsNoPendingInput = isAntigravityIdleComposerScreen;
    h.recheck.mockResolvedValue({ submitted: true });
    h.scope.cliAdapter.writeInput = vi.fn()
      .mockResolvedValueOnce({ submitted: false, recheck: h.recheck })
      .mockResolvedValue({ submitted: true });

    await h.flush();
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    h.scope.pendingMessages.push({ turnId: 'om_turn2', content: 'follow up' });
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // First 20s recheck sees unattributed history + empty composer (1/2): still holds.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // Second 20s recheck sees empty composer again (2/2): releases quarantine and delivers follow-up without deadlocking.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('follow up');
  });

  function ordinaryFirstTurnHarness(initialScreen: string) {
    const h = harness();
    let screen = initialScreen;
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      turnId: 'om_turn1',
      content: 'first message',
    });
    Object.assign(h.scope, {
      lastInitConfig: { cliId: 'antigravity' },
      inputDeliveryObservedCliSessionId: undefined,
      effectiveBackendType: 'hc',
      captureBackendScreen: () => screen,
      backendScreenEvidenceIsAuthoritativeForMutation: () => true,
      diagnoseBackendSubmitFailure,
      shouldWaitThroughBusyTurn,
      claudeComposerHoldsInput,
      decideSessionStartGatedSubmitWarning,
      busyProbeRegion: (text: string) => text,
      SUBMIT_DIAG_BUSY_SILENCE_MAX_EXTRA: 12,
      SUBMIT_DIAG_ACTIVE_SILENCE_MAX_EXTRA: 3,
      shareableStuckScreenTail: () => '',
      classifyStuckPage,
      cliLifetimeNonce: 'lifetime',
      currentBotmuxTurnId: 'om_turn1',
      cliName: () => 'Antigravity',
      armAntigravityCotForTurn: vi.fn(),
      shouldPreserveAntigravitySubmittedTurn: () => false,
      applyAuthoritativeAntigravitySessionId: vi.fn(),
      acknowledgeNativeInputConsumed: vi.fn(),
      recordStructuredInput: vi.fn(),
      markTurnRetired: vi.fn(),
      isRemoteBackendType: () => false,
      currentBotmuxDispatchAttempt: undefined,
      settledAbsorbedTurnsByKey: new Set<string>(),
      settledAbsorbedKey: () => '',
      randomBytes,
    });
    h.scope.submitUnconfirmedNotice = loadWorkerFunction('submitUnconfirmedNotice', h.scope);
    h.scope.cliAdapter.id = 'antigravity';
    h.scope.cliAdapter.busyPattern = /esc to cancel/;
    h.scope.cliAdapter.quarantineUnconfirmedSubmits = true;
    h.scope.cliAdapter.screenShowsNoPendingInput = isAntigravityIdleComposerScreen;
    h.scope.cliAdapter.writeInput = vi.fn()
      .mockResolvedValueOnce({ submitted: false, recheck: h.recheck })
      .mockResolvedValue({ submitted: true });
    return {
      ...h,
      setScreen: (next: string) => { screen = next; },
      warnings: () => h.scope.send.mock.calls.filter(([msg]: any[]) => msg?.type === 'user_notify'),
    };
  }

  it('warns and releases an unattributed first-turn receipt after two empty error screens so queued turns proceed', async () => {
    const errorEmptyScreen = 'Individual quota reached\nError ID: err-123\n──────────\n> \n──────────\n? for shortcuts\n';
    const h = ordinaryFirstTurnHarness(errorEmptyScreen);
    // history.jsonl matched without a conversation UUID (unattributed receipt).
    h.recheck.mockResolvedValue({ submitted: true });

    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.queue.hasPendingTurn('om_turn1', undefined)).toBe(true);

    // Follow-up arrives while first turn is quarantined.
    h.scope.pendingMessages.push({ turnId: 'om_turn2', content: 'second message' });
    await h.flush();
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // First empty screen at 20s: warns once, keeps quarantine until a second consecutive empty screen confirms.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.warnings()).toHaveLength(1);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // Second consecutive empty screen at 40s: releases quarantine, drops mark, stops chain, delivers successor.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.queue.hasPendingTurn('om_turn1', undefined)).toBe(false);
    expect(h.submitFailureChains.size()).toBe(0);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('second message');
    expect(h.warnings()).toHaveLength(1);

    // Must not keep retrying infinitely after release.
    const rechecksAfterRelease = h.recheck.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.recheck).toHaveBeenCalledTimes(rechecksAfterRelease);
    expect(h.warnings()).toHaveLength(1);
  });

  it('keeps quarantine on an unattributed receipt while a draft is parked, warns once, and releases after manual clear', async () => {
    const parkedScreen = '──────────\n> first message\n──────────\n? for shortcuts\n';
    const emptyScreen = '──────────\n> \n──────────\n? for shortcuts\n';
    const h = ordinaryFirstTurnHarness(parkedScreen);
    h.recheck.mockResolvedValue({ submitted: true });

    await h.flush();
    h.scope.pendingMessages.push({ turnId: 'om_turn2', content: 'second message' });
    await h.flush();

    // Draft stays parked across multiple polls: warns once, never merges successor into parked draft.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.queue.hasPendingTurn('om_turn1', undefined)).toBe(true);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
    expect(h.warnings()).toHaveLength(1);
    expect(h.warnings()[0][0].message).toBe('submitDiag.draft_parked_held');

    // User clears the composer in Web terminal: two consecutive empty screens release quarantine without re-warning.
    h.setScreen(emptyScreen);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.queue.hasPendingTurn('om_turn1', undefined)).toBe(false);
    expect(h.submitFailureChains.size()).toBe(0);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('second message');
    expect(h.warnings()).toHaveLength(1);
  });

  it('holds quarantine silently while busy on an unattributed receipt and confirms when an owned cliSessionId arrives', async () => {
    const busyScreen = 'Working...\n──────────\n> \n──────────\nesc to cancel\n';
    const h = ordinaryFirstTurnHarness(busyScreen);
    h.recheck.mockResolvedValue({ submitted: true });

    await h.flush();
    h.scope.pendingMessages.push({ turnId: 'om_turn2', content: 'second message' });
    await h.flush();

    // Busy screen suppresses premature warning and holds quarantine.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();
    expect(h.warnings()).toHaveLength(0);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);

    // Once the CLI establishes its native session id, owned receipt confirms cleanly and delivers successor.
    h.recheck.mockResolvedValue({ submitted: true, ownershipProven: true, cliSessionId: 'agy-conv-first' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.warnings()).toHaveLength(0);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('second message');
  });

  it('releases a quarantined first-turn usage-limit error after two empty screens instead of polling forever', async () => {
    const errorEmptyScreen = 'Individual quota reached\nError ID: err-quota\n──────────\n> \n──────────\n? for shortcuts\n';
    const h = ordinaryFirstTurnHarness(errorEmptyScreen);
    h.recheck.mockResolvedValue(false);
    h.scope.usageLimitTracker = { currentTurn: () => 1, beginTurn: () => 1, detectedThisTurn: () => true };

    await h.flush();
    h.scope.pendingMessages.push({ turnId: 'om_turn2', content: 'second message' });
    await h.flush();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).not.toBeNull();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.scope.inputDeliveryQuarantine).toBeNull();
    expect(h.queue.hasPendingTurn('om_turn1', undefined)).toBe(false);
    expect(h.submitFailureChains.size()).toBe(0);
    expect(h.scope.cliAdapter.writeInput).toHaveBeenCalledTimes(2);
    expect(h.scope.cliAdapter.writeInput.mock.calls[1][1]).toBe('second message');
    expect(h.warnings()).toHaveLength(0);
  });
});
