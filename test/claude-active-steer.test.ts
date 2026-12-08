import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { activeClaudeSteerRefusal, activeClaudeSteerTurnId, sameActiveClaudeDelivery, validActiveClaudeDeliveryId,
  type ActiveClaudeSteerInput, type ActiveClaudeSteerResult } from '../src/core/active-claude-steer.js';
import { readActiveClaudeDelivery, recordActiveClaudeDelivery } from '../src/services/claude-input-receipt.js';
import type { PendingCliInput } from '../src/utils/pending-input-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const nativeSessionId = '11111111-2222-4333-8444-555555555555';
const input: ActiveClaudeSteerInput = {
  appId: 'cli_fixture', sessionId: 'session_fixture', chatId: 'oc_fixture',
  threadId: 'omt_fixture', expectedTurnId: 'om_host', expectedAttempt: 2,
  sourceTurnId: 'om_source', sourceMessageId: 'om_source', deliveryId: 'a'.repeat(64),
  content: '<workspace_recall trust="untrusted">Relevant evidence</workspace_recall>',
};

it('routes only a live native foreground with the requested turn and attempt', () => {
  const scope = {
    matchesActiveClaudeScope: () => true,
    closeRequested: false,
    usesClaudeForegroundFifo: () => true,
    isDutyTurn: () => false,
    sessionId: input.sessionId,
    bridgeBaselineDone: true,
    bridgeIngest: vi.fn(),
    emittedTurnTerminals: { statusOf: vi.fn((): string | undefined => undefined) },
    currentBotmuxTurnId: input.expectedTurnId,
    currentBotmuxDispatchAttempt: input.expectedAttempt,
    activeTurnAuthority: { snapshot: vi.fn((): { turnId: string; dispatchAttempt?: number; started: boolean } => ({
      turnId: input.expectedTurnId, dispatchAttempt: input.expectedAttempt, started: true })) },
    backgroundTaskTracker: { hasOpenForegroundTurn: () => true, hasQueuedTaskWake: () => false },
    claudeForegroundRuntime: vi.fn((): object | undefined => ({ nativeId: nativeSessionId })),
    backgroundAuthorityHold: { isWakeActive: () => false },
    pendingMessages: [{ turnId: 'om_queued', dispatchAttempt: 3 }],
  };
  const route = loadWorkerFunction<(target: ActiveClaudeSteerInput, turnId: string, attempt?: number) => string>(
    'activeClaudeRoute', scope,
  );
  expect(route(input, input.expectedTurnId, input.expectedAttempt)).toBe('active');
  expect(route(input, input.expectedTurnId, 3)).toBe('ended');
  expect(route(input, 'om_queued', 3)).toBe('pending');
  expect(route(input, 'om_other', input.expectedAttempt)).toBe('ended');
  // The host bookkeeping names A while native authority already belongs to
  // another turn or attempt: a delivery bound to A must not enter that turn.
  scope.activeTurnAuthority.snapshot.mockReturnValueOnce({ turnId: 'om_other', dispatchAttempt: input.expectedAttempt, started: true });
  expect(route(input, input.expectedTurnId, input.expectedAttempt)).toBe('pending');
  scope.activeTurnAuthority.snapshot.mockReturnValueOnce({ turnId: input.expectedTurnId, dispatchAttempt: 3, started: true });
  expect(route(input, input.expectedTurnId, input.expectedAttempt)).toBe('pending');
  scope.activeTurnAuthority.snapshot.mockReturnValueOnce({ turnId: input.expectedTurnId, dispatchAttempt: input.expectedAttempt, started: false });
  expect(route(input, input.expectedTurnId, input.expectedAttempt)).toBe('pending');
  scope.claudeForegroundRuntime.mockReturnValue(undefined);
  expect(route(input, input.expectedTurnId, input.expectedAttempt)).toBe('pending');
  scope.emittedTurnTerminals.statusOf.mockReturnValue('completed');
  expect(route(input, input.expectedTurnId, input.expectedAttempt)).toBe('ended');
});

it('admits one bound active delivery and rejects an ended or withdrawn origin before enqueue', () => {
  const pendingMessages: PendingCliInput[] = [];
  const scope = {
    matchesActiveClaudeScope: () => true, closeRequested: false, sessionId: input.sessionId,
    activeClaudeRoute: vi.fn((_scope: unknown, turnId: string, attempt?: number) =>
      turnId === input.expectedTurnId && attempt === input.expectedAttempt ? 'active' : 'ended'),
    activeClaudeSourceWithdrawn: vi.fn(() => false),
    emittedTurnTerminals: { statusOf: () => undefined },
    claudeSteerJournal: 'unused', claudeSteerReceipts: [], cliSubmissionInFlight: undefined,
    readActiveClaudeDelivery: () => undefined, refusedActiveClaudeDeliveries: new Map(),
    activeClaudeSteerRefusal, activeClaudeSteerTurnId, sameActiveClaudeDelivery, validActiveClaudeDeliveryId,
    pendingMessages,
    sendToPty: vi.fn((content: string, turnId: string, opts: Pick<PendingCliInput, 'activeClaudeSteer'>) => {
      pendingMessages.push({ content, turnId, ...opts });
      return true;
    }),
  };
  const admit = loadWorkerFunction<(input: ActiveClaudeSteerInput) => ActiveClaudeSteerResult>(
    'admitActiveClaudeSteer', scope,
  );
  Object.assign(scope, { activeClaudeInputRefusal: loadWorkerFunction('activeClaudeInputRefusal', scope) });
  expect(admit(input)).toEqual({ status: 'accepted' });
  expect(admit(input)).toEqual({ status: 'accepted' });
  expect(admit({ ...input, expectedAttempt: 3 })).toEqual({ status: 'rejected', reason: 'delivery-conflict' });
  expect(admit({ ...input, expectedTurnId: 'om_other_host' })).toEqual({ status: 'rejected', reason: 'delivery-conflict' });
  expect(admit({ ...input, deliveryId: 'd'.repeat(64), expectedTurnId: 'om_other_host' }))
    .toEqual({ status: 'not-active', reason: 'not-active' });
  expect(pendingMessages).toHaveLength(1);
  scope.activeClaudeRoute.mockReturnValue('ended');
  expect(admit({ ...input, deliveryId: 'b'.repeat(64) })).toEqual({ status: 'not-active', reason: 'not-active' });
  scope.activeClaudeRoute.mockReturnValue('active');
  scope.activeClaudeSourceWithdrawn.mockReturnValue(true);
  expect(admit({ ...input, deliveryId: 'c'.repeat(64) })).toEqual({ status: 'rejected', reason: 'withdrawn' });
  expect(scope.sendToPty).toHaveBeenCalledOnce();
});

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

it.each([true, false])('retains the first native placement across duplicate callbacks and lookup (absorbed=%s)', absorbed => {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-active-claude-steer-'));
  try {
    const { content, ...binding } = input;
    const turnId = activeClaudeSteerTurnId(input.deliveryId);
    const path = join(directory, nativeSessionId + '.jsonl');
    const attempt = { item: { turnId, content, activeClaudeSteer: binding }, status: 'consumed', path };
    const scope = {
      cliAdapter: { claudeDataDir: directory }, lastInitConfig: { adoptMode: false },
      basename, claudeSteerJournal: directory, claudeSteerReceipts: [attempt],
      refreshClaudeSteerReceipt: vi.fn(), acknowledgeNativeInputConsumed: vi.fn(), recordActiveClaudeDelivery,
    };
    Object.assign(scope, { persistActiveClaudeNativeReceipt: loadWorkerFunction('persistActiveClaudeNativeReceipt', scope) });
    const notify = loadWorkerFunction<(turn: { turnId: string; userUuid: string; absorbedIntoTurnId?: string;
      absorbedIntoDispatchAttempt?: number }, evidence: { fullContentMatch: boolean; sourceJsonlPath: string }) => void>(
      'notifyNativeTranscriptConsumedLarkTurn', scope,
    );
    const turn = { turnId, userUuid: 'native-anchor', ...(absorbed
      ? { absorbedIntoTurnId: input.expectedTurnId, absorbedIntoDispatchAttempt: input.expectedAttempt } : {}) };
    notify(turn, { fullContentMatch: false, sourceJsonlPath: path });
    expect(readActiveClaudeDelivery(directory, input.deliveryId)).toBeUndefined();
    notify(turn, { fullContentMatch: true, sourceJsonlPath: path });
    notify({ turnId, userUuid: 'late-duplicate' }, { fullContentMatch: true, sourceJsonlPath: path });
    expect(readActiveClaudeDelivery(directory, input.deliveryId)?.receipt).toEqual({
      deliveryId: input.deliveryId, expectedTurnId: input.expectedTurnId, expectedAttempt: 2,
      actualTurnId: absorbed ? input.expectedTurnId : turnId,
      ...(absorbed ? { actualAttempt: 2 } : {}), nativeSessionId, nativeAnchor: 'native-anchor',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
