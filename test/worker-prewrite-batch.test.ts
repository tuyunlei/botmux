import { TurnTerminalDeduper } from '../src/services/turn-terminal-deduper.js';
import { applyTurnInputToStructured } from '../src/core/plugins/turn-input/worker-input.js';
import { afterEach, expect, it, vi } from 'vitest';
import { plainTextPlacement, PrewriteBatches } from '../src/utils/prewrite-batch.js';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import { inputForcesSerialTurn, type PendingCliInput } from '../src/utils/pending-input-queue.js';
import { InflightInputTracker } from '../src/core/inflight-input-tracker.js';
import { applyTurnInput } from '../src/core/plugins/turn-input/contract.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const origin = {
  sessionId: 'test-session', chatId: 'room', rootMessageId: 'root', threadId: 'thread',
  senderOpenId: 'sender', text: 'plain', msgType: 'text', resources: 0, attachments: 0,
};
const message = (name: string): PendingCliInput => ({
  content: name, turnId: 'om_' + name, chatPrompt: true, plainTextPlacement: plainTextPlacement(origin),
  trustedCaller: { senderType: 'user', requestUserOpenId: 'sender' }, turnCallerOpenId: 'sender',
});
const route = () => 'thread:root';
const available = () => true;
afterEach(() => vi.useRealTimers());

function harness(cliId = 'antigravity') {
  const { scope, flush } = workerSubmitHarness();
  Object.assign(scope, {
    lastInitConfig: { cliId, pluginTurnContext: 'prepare', chatId: 'room' },
    cliAdapter: { id: cliId, reliableTurnTerminal: true, supportsActiveTurnSteer: () => true,
      writeInput: vi.fn(async () => ({ submitted: true })) },
    armAntigravityCotForTurn: vi.fn(), resolveAntigravityProofTranscriptPath: () => undefined,
    resolveAntigravityTranscriptPath: () => undefined, workerLarkRecall: () => undefined,
    prewriteBatches: new PrewriteBatches(), turnReplyRoute: () => ({ replyRoute: route() }),
    inflightInputs: new InflightInputTracker(), cancelledQueuedTurnIds: new Set(),
    markTurnExecutionStart: vi.fn(), applyTurnInput, applyTurnInputToStructured,
    prepareWorkerTurnInput: vi.fn(async () => ({ context: '', replacements: [] })),
  });
  scope.pendingMessages.splice(0, 1, message('first'));
  return { scope, flush };
}

it('writes an unchanged singleton without advancing the clock', async () => {
  const { scope, flush } = harness();
  vi.useFakeTimers();
  await flush();
  expect(scope.cliAdapter.writeInput.mock.calls.map((call: unknown[]) => call[1])).toEqual(['first']);
  expect(scope.prewriteBatches.members('om_first')).toEqual([]);
});

it('Antigravity freezes the prefix after recall cancellation and before the first write', async () => {
  const { scope, flush } = harness();
  let resume!: () => void;
  const started = new Promise<void>(resolve => {
    scope.prepareWorkerTurnInput.mockImplementationOnce(() => new Promise(done => {
      resume = () => done({ context: '', replacements: [] });
      resolve();
    }));
  });
  const writing = flush();
  await started;
  Object.assign(scope, {
    initPromptMaterialized: true, rememberTurnLinkRefMode: vi.fn(), inputForcesSerialTurn,
    shouldWriteNow, commandLineWritesPending: 0, preemptActiveTurnForNewMessage: () => false,
    recoverSessionRenameAfterPersistentReattach: () => false,
  });
  scope.idleDetector.isStartupComplete = () => true;
  scope.freshnessInputQueue.enqueueNormal = (item: PendingCliInput) => scope.pendingMessages.push(item);
  const second = message('second');
  const enqueue = loadWorkerFunction('sendToPty', scope);
  expect(enqueue(second.content, second.turnId, second)).toBe(true);
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  resume();
  await writing;
  expect(scope.prepareWorkerTurnInput).toHaveBeenCalledTimes(1);
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  const text = scope.cliAdapter.writeInput.mock.calls[0][1];
  expect(text).toMatch(/om_first.*first.*om_second.*second/s);
  expect(scope.pendingMessages).toHaveLength(0);
  expect(scope.markTurnExecutionStart.mock.calls.map((c: string[]) => c[0]).sort()).toEqual(['om_first', 'om_second']);
  expect(scope.inflightInputs.onCliExit()).toBe(1);
  const [retry] = scope.inflightInputs.takeCarryOver();
  expect(retry.content).toBe(text);
  expect(retry.structuredSourceTurnIds).toEqual(['om_first', 'om_second']);
  expect(scope.prewriteBatches.settle(retry.turnId)).toEqual(['om_second']);
  expect(scope.prewriteBatches.settle(retry.turnId)).toEqual([]);
});

it('stops at the first mismatched sender, authority, placement, route or independent delivery', () => {
  for (const patch of [
    ...[{ sessionId: 'other' }, { chatId: 'other' }, { threadId: 'other' }, { rootMessageId: 'other' },
      { text: ' /help' }, { msgType: 'image' }, { msgType: 'file' }, { attachments: 1 }, { resources: 1 }]
      .map(change => ({ plainTextPlacement: plainTextPlacement({ ...origin, ...change }) })),
    { trustedCaller: undefined }, { trustedCaller: { senderType: 'user', requestUserOpenId: 'other' } },
    { trustedController: { requestUserOpenId: 'other' } }, { dispatchAttempt: 1 }, { content: '/status' },
    { queueAfterActiveTurn: true }, { turnId: 'webhook_event' }, { turnId: 'sched:job' },
    { plainTextPlacement: undefined }, { activeTurnSteer: true }, { noReplay: true },
    { codexAppInput: { text: 'structured' } }, { queuedActivationToken: 'single' },
  ]) {
    const head = message('first');
    const queue = [{ ...message('second'), ...patch } as PendingCliInput, message('third')];
    new PrewriteBatches().coalesce(head, queue, route, available);
    expect(queue).toHaveLength(2);
    expect(head).toEqual(message('first'));
  }
  for (const blocked of ['route', 'written']) {
    const queue = [message('second'), message('third')];
    new PrewriteBatches().coalesce(message('first'), queue,
      id => blocked === 'route' && id === 'om_second' ? 'other' : route(),
      id => blocked !== 'written' || id !== 'om_second');
    expect(queue).toHaveLength(2);
  }
});

it('rebinds surviving members before settling a recalled head on retry', () => {
  const { scope } = harness();
  const head = message('first');
  const queue = [message('second'), message('third')];
  scope.prewriteBatches.coalesce(head, queue, route, available);
  scope.lastInitConfig.larkAppId = 'fixture';
  scope.config = { session: { dataDir: 'unused' } };
  scope.LarkTurnRecall = class {
    bindUnwrittenInputToCurrentRoute() { return true; }
    recalledInput(_session: string, id: string) { return id === 'om_first' ? [id] : []; }
    deferPlaceholders() {}
  };
  scope.removePromptContextForTurn = vi.fn();
  scope.emitTurnTerminal = vi.fn((id: string) => expect(scope.prewriteBatches.settle(id)).toEqual([]));
  expect(loadWorkerFunction('pruneRecalledQueuedBatch', scope)(head)).toBe(true);
  expect(scope.emitTurnTerminal).toHaveBeenCalledWith('om_first', 'cancelled', 'lark_message_recalled');
  expect(head.turnId).toBe('om_second');
  expect(head.content).not.toContain('first');
  expect(scope.prewriteBatches.settle(head.turnId)).toEqual(['om_third']);
});

it('propagates native consumption and terminal coverage exactly once for each member', async () => {
  const { scope, flush } = harness();
  scope.pendingMessages.push(message('second'));
  await flush();
  Object.assign(scope, {
    acknowledgedAntigravityConsumption: new Set(), startupNativeInputSeen: false,
    lastWrittenCliInput: undefined, currentBotmuxTurnId: 'om_first', currentBotmuxDispatchAttempt: undefined,
    kimiActivityObserver: undefined, thinkingTurn: undefined, traexQuotaPending: undefined,
    traexModelAccessSwitchNotice: undefined, cancelSubmitFailureChainForTerminal: vi.fn(),
    emittedTurnTerminals: new TurnTerminalDeduper(), lastTurnFailureSurfacedAtMs: undefined,
    traexAutoModelController: undefined, turnExecutionClock: { settle: () => undefined, forget: vi.fn() },
    releaseActiveTurnAuthority: () => true, scheduleConsumedQueuedTurnAdvance: vi.fn(),
    retireTerminatedQueuedTurn: vi.fn(), terminalReleasesDurableTurn: () => false,
    remoteRunnerRecoveredTurnInFlight: false, sandboxRelayCapability: null,
    completeManagedTurnOriginRevocation: vi.fn(),
  });
  scope.acknowledgeNativeInputConsumed = loadWorkerFunction('acknowledgeNativeInputConsumed', scope);
  scope.emitTurnTerminal = loadWorkerFunction('emitTurnTerminal', scope);
  for (let n = 0; n < 2; n++) scope.acknowledgeNativeInputConsumed('om_first', 'antigravity_transcript_user_input');
  for (let n = 0; n < 2; n++) scope.emitTurnTerminal('om_first', 'completed');
  const sent = scope.send.mock.calls.map(([msg]: any[]) => msg);
  for (const type of ['native_input_consumed', 'turn_terminal']) {
    const events = sent.filter((msg: any) => msg.type === type);
    expect(events.map((msg: any) => msg.turnId)).toEqual(['om_first', 'om_second']);
    expect(events[1].absorbedIntoTurnId).toBe('om_first');
    if (type === 'turn_terminal') expect(events[0].absorbedTurnIds).toEqual(['om_second']);
  }
});

it('commits both deferred Codex receipts on a single successful submit', async () => {
  const { scope, flush } = harness('codex');
  scope.pendingMessages.push(message('second'));
  scope.currentCodexObservedPid = () => undefined;
  scope.deferNativeCodexInputCommit = () => true;
  scope.deferTurnInputCommitUntilSubmission = () => true;
  scope.acknowledgeTurnInputCommitted = vi.fn();
  await flush();
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  expect(scope.acknowledgeTurnInputCommitted.mock.calls.map((c: string[]) => c[0])).toEqual(['om_first', 'om_second']);
});

it('keeps a message arriving inside writeInput for the next submit', async () => {
  const { scope, flush } = harness();
  scope.cliAdapter.writeInput.mockImplementationOnce(async () => {
    scope.pendingMessages.push(message('late'));
    return { submitted: true };
  });
  await flush();
  expect(scope.cliAdapter.writeInput.mock.calls[0][1]).toBe('first');
  expect(scope.pendingMessages).toEqual([message('late')]);
});
