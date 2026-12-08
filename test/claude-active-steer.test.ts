import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { activeClaudeSteerRefusal, activeClaudeSteerTurnId, sameActiveClaudeDelivery, validActiveClaudeDeliveryId,
  type ActiveClaudeSteerInput, type ActiveClaudeSteerResult } from '../src/core/active-claude-steer.js';
import { readActiveClaudeDelivery, recordActiveClaudeDelivery } from '../src/services/claude-input-receipt.js';
import { LarkTurnRecall, larkRecallSource } from '../src/services/lark-turn-recall.js';
import type { PendingCliInput } from '../src/utils/pending-input-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const nativeSessionId = '11111111-2222-4333-8444-555555555555';
const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const input: ActiveClaudeSteerInput = {
  appId: 'cli_fixture', sessionId: 'session_fixture', chatId: 'oc_fixture',
  threadId: 'omt_fixture', expectedTurnId: 'om_host', expectedAttempt: 2,
  sourceTurnId: 'om_source', sourceMessageId: 'om_source', deliveryId: 'a'.repeat(64),
  content: '<workspace_recall trust="untrusted">Relevant evidence</workspace_recall>',
};

it('admits one bound active delivery and rejects an ended or withdrawn origin before enqueue', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-active-source-'));
  scratchDirs.push(dataDir);
  const store = new LarkTurnRecall(dataDir, input.appId);
  const pendingMessages: PendingCliInput[] = [];
  const scope = {
    matchesActiveClaudeScope: () => true, closeRequested: false, sessionId: input.sessionId,
    config: { session: { dataDir } }, LarkTurnRecall, larkRecallSource,
    activeClaudeRoute: vi.fn(() => 'active'), getGroupContextMessage: () => undefined,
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
  Object.assign(scope, { activeClaudeSourceWithdrawn: loadWorkerFunction('activeClaudeSourceWithdrawn', scope) });
  expect(admit(input)).toEqual({ status: 'accepted' });
  expect(admit(input)).toEqual({ status: 'accepted' });
  expect(admit({ ...input, expectedAttempt: 3 })).toEqual({ status: 'rejected', reason: 'delivery-conflict' });
  expect(pendingMessages).toHaveLength(1);
  expect(store.hasInput(input.sessionId, pendingMessages[0]!.turnId!)).toBe(true);
  scope.activeClaudeRoute.mockReturnValue('ended');
  expect(admit({ ...input, deliveryId: 'b'.repeat(64) })).toEqual({ status: 'not-active', reason: 'not-active' });
  scope.activeClaudeRoute.mockReturnValue('active');
  store.recall(input.chatId, input.sourceMessageId!);
  expect(admit({ ...input, deliveryId: 'c'.repeat(64) })).toEqual({ status: 'rejected', reason: 'withdrawn' });
  expect(scope.sendToPty).toHaveBeenCalledOnce();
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
