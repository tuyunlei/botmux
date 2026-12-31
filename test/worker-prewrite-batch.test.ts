import { LarkTurnRecall, isRecallTurnId } from '../src/services/lark-turn-recall.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  messageId: 'om_fixture', sessionId: 'test-session', chatId: 'room', rootMessageId: 'root', threadId: 'thread',
  senderOpenId: 'sender', text: 'plain', msgType: 'text', resources: 0, attachments: 0,
};
const message = (name: string): PendingCliInput => ({
  content: name, turnId: 'om_' + name, chatPrompt: true, plainTextPlacement: plainTextPlacement({ ...origin, messageId: 'om_' + name }),
  trustedCaller: { senderType: 'user', requestUserOpenId: 'sender' }, turnCallerOpenId: 'sender',
});
const route = () => 'thread:root';
const available = () => true;
afterEach(() => vi.useRealTimers());

function harness(cliId = 'antigravity', pluginTurnContext?: 'prepare' | 'replay') {
  const { scope, flush } = workerSubmitHarness();
  Object.assign(scope, {
    lastInitConfig: { cliId, ...(pluginTurnContext ? { pluginTurnContext } : {}), chatId: 'room' },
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

it('Antigravity prepares a message arriving during head preparation before combining it', async () => {
  const { scope, flush } = harness('antigravity', 'prepare');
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
  expect(scope.prepareWorkerTurnInput).toHaveBeenCalledTimes(2);
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledTimes(1);
  expect(scope.cliAdapter.writeInput.mock.calls[0][1]).toContain('second');
  expect(scope.pendingMessages).toEqual([]);
});

it('stops at the first mismatched sender, authority, placement, route or independent delivery', () => {
  for (const patch of [
    ...[{ sessionId: 'other' }, { chatId: 'other' }, { threadId: 'other' }, { rootMessageId: 'other' },
      { text: ' /help' }, { msgType: 'image' }, { msgType: 'file' }, { attachments: 1 }, { resources: 1 }]
      .map(change => ({ plainTextPlacement: plainTextPlacement({ ...origin, ...change }) })),
    { trustedCaller: undefined }, { trustedCaller: { senderType: 'user', requestUserOpenId: 'other' } },
    { trustedController: { requestUserOpenId: 'other' } }, { dispatchAttempt: 1 }, { content: '/status' },
    { queueAfterActiveTurn: true },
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

function routed(name: string): PendingCliInput {
  return { ...message(name), turnId: 'trg_proposal_' + name, noReplay: true, codexAppSteerable: true,
    content: 'packet ' + name + ' [quote-' + name + ']',
    plainTextPlacement: { sessionId: 'session', chatId: 'room', threadId: 'thread',
      sender: 'ou_sender', root: 'om_root', messageId: 'om_' + name, parentId: 'om_parent_' + name } };
}

function mixedInputs() {
  const click = routed('click');
  click.content = 'sender THUMBSUP';
  click.plainTextPlacement = { sessionId: origin.sessionId, chatId: origin.chatId, threadId: origin.threadId,
    root: origin.rootMessageId, sender: origin.senderOpenId, messageId: 'om_answer' };
  const mention = { ...message('mention'), codexAppSteerable: true as const,
    plainTextPlacement: plainTextPlacement({ ...origin, messageId: 'om_mention', parentId: 'om_question' }) };
  return { click, mention };
}

it('writes a human request exactly once on its own turn after an Antigravity proposal', async () => {
  const { scope, flush } = harness();
  const turnId = 'trg_proposal_running';
  Object.assign(scope, {
    currentBotmuxTurnId: turnId, isPromptReady: false, currentTurnHasFinalEvidence: () => false,
    inputForcesSerialTurn, appendAbsorbedReplyNote: vi.fn(), crossPrincipalIsolationOn: () => false,
  });
  for (const name of ['usesAdapterActiveTurnSteer', 'adapterPromptMaySteer', 'activeTurnBlocks',
    'turnAuthorityIdentity', 'markActiveTurnStarted']) scope[name] = loadWorkerFunction(name, scope);
  scope.markActiveTurnStarted({ turnId });
  expect(scope.adapterPromptMaySteer({ ...message('bot'), trustedCaller: { senderType: 'bot' } })).toBe(true);
  expect(scope.activeTurnBlocks(message('first'))).toBe(true);
  await flush();
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  expect(scope.pendingMessages.map((item: PendingCliInput) => item.turnId)).toEqual(['om_first']);
  scope.activeTurnAuthority.releaseExact({ turnId });
  scope.turnTerminalEmitted = (id: string) => id === turnId;
  scope.markTurnRetired = (id: string) => scope.retiredTurnIds.add(id);
  scope.isPromptReady = true;
  await flush();
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(scope.activeTurnAuthority.snapshot()?.turnId).toBe('om_first');
  expect(scope.pendingMessages).toHaveLength(0);
});

it('steers a reaction followed by a mention in FIFO order while busy', async () => {
  const { scope, flush } = harness('antigravity', 'prepare');
  const { click, mention } = mixedInputs();
  scope.pendingMessages.splice(0, 1, click, mention);
  const turnId = 'om_running';
  Object.assign(scope, { currentBotmuxTurnId: turnId, isPromptReady: false,
    currentTurnHasFinalEvidence: () => false, programStatusBlockedHoldsTypeAhead: () => false,
    privateTurnBlocksSuccessor: () => false, isDutyTurn: () => false, appendAbsorbedReplyNote: vi.fn(),
    inputForcesSerialTurn });
  scope.activeTurnAuthority.reserve({ turnId });
  scope.activeTurnAuthority.markStarted({ turnId });
  scope.usesAdapterActiveTurnSteer = loadWorkerFunction('usesAdapterActiveTurnSteer', scope);
  scope.adapterPromptMaySteer = loadWorkerFunction('adapterPromptMaySteer', scope);
  await flush();
  await new Promise<void>(resolve => setImmediate(resolve)); // one steer per flush, then a microtask
  expect(scope.cliAdapter.writeInput.mock.calls.map((call: unknown[]) => call[1])).toEqual([click.content, mention.content]);
});

it.each([true, false])('combines waiting native and routed inputs on idle (reaction first: %s)', async first => {
  const { scope, flush } = harness('antigravity', 'prepare');
  const { click, mention } = mixedInputs();
  if (!first) click.content = 'routed text';
  const items = first ? [click, mention] : [mention, click];
  scope.pendingMessages.splice(0, 1, ...items);
  scope.isPromptReady = false;
  scope.usesAdapterActiveTurnSteer = () => true;
  scope.adapterPromptMaySteer = () => false;
  await flush();
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  scope.isPromptReady = true;
  await flush();
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  const text = scope.cliAdapter.writeInput.mock.calls[0][1];
  expect(text).toContain('[message_id: om_answer] [sender: sender] [reply_root: root]');
  expect(text).toContain('[message_id: om_mention] [sender: sender] [reply_root: root] [reply_to: om_question]');
  expect(text).toMatch(first ? /THUMBSUP[\s\S]*om_mention/ : /om_mention[\s\S]*routed text/);
  expect(items[0].noReplay).toBe(true);
  expect(scope.prewriteBatches.members(items[0].turnId)).toEqual([items[1].turnId]);
});

it('matches legacy native tuples and restores replay policies on a split', () => {
  const { click, mention } = mixedInputs();
  mention.plainTextPlacement = JSON.stringify(['test-session', 'room', 'thread', 'root', 'sender']);
  const batches = new PrewriteBatches();
  batches.coalesce(mention, [click], route, available);
  expect(mention.noReplay).toBe(true);
  expect(batches.split(mention)?.map(item => item.noReplay)).toEqual([undefined, true]);
});

it('restores native replay when the routed head is recalled before writing', () => {
  const { click, mention } = mixedInputs();
  const batches = new PrewriteBatches();
  batches.coalesce(click, [mention], route, available);
  batches.bind(click, click.mergedInputs!.slice(1));
  expect(click.turnId).toBe(mention.turnId);
  expect(click.noReplay).toBeUndefined();
  expect(click.content).not.toContain('THUMBSUP');
});

it('keeps mixed inputs separate across caller, controller and reply boundaries', () => {
  for (const patch of [{ trustedCaller: undefined }, { trustedCaller: { senderType: 'user', requestUserOpenId: 'other' } },
    { trustedController: { requestUserOpenId: 'other' } }, { trustedCaller: { ...message('x').trustedCaller, source: 'schedule_creator' } }]) {
    const { click, mention } = mixedInputs();
    Object.assign(click, patch);
    expect(new PrewriteBatches().prefix(click, [mention], route, available)).toEqual([]);
  }
  const { click, mention } = mixedInputs();
  expect(new PrewriteBatches().prefix(click, [mention], id => id === click.turnId ? 'silent' : route(), available)).toEqual([]);
});

it.each(['prepare', 'replay'] as const)('combines three quiet routed inputs after independent plugin %s', async mode => {
  const { scope, flush } = harness('antigravity', mode);
  scope.turnReplyRoute = () => ({ replyRoute: 'silent' });
  scope.cliAdapter.writeInputDefersPreparation = true;
  scope.cliAdapter.writeInput.mockImplementation(async (_pty: unknown, _text: string, context: any) => {
    expect(context.beforeSubmit()).toBe(true);
    return { submitted: true };
  });
  scope.pendingMessages.splice(0, 1, ...['one', 'two', 'three'].map(routed));
  scope.prepareWorkerTurnInput.mockImplementation(async (_cfg: unknown, id: string) => ({
    context: 'context-' + id, replacements: [{ original: 'packet', replacement: 'body-' + id }],
  }));
  scope.isPromptReady = false;
  scope.usesAdapterActiveTurnSteer = () => true;
  scope.adapterPromptMaySteer = () => false;
  await flush();
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  scope.isPromptReady = true;
  await flush();
  expect(scope.prepareWorkerTurnInput).toHaveBeenCalledTimes(3);
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  const text = scope.cliAdapter.writeInput.mock.calls[0][1];
  for (const name of ['one', 'two', 'three']) {
    expect(text).toContain('context-trg_proposal_' + name);
    expect(text).toContain('[message_id: om_' + name + '] [sender: ou_sender] [reply_root: om_root]');
    expect(text).toContain('[reply_to: om_parent_' + name + ']');
    expect(text).toContain('body-trg_proposal_' + name + ' ' + name + ' [quote-' + name + ']');
  }
  expect(scope.prewriteBatches.members('trg_proposal_one')).toEqual(['trg_proposal_two', 'trg_proposal_three']);
  expect(scope.pendingMessages).toHaveLength(0);
});

it('drops a middle recall during preparation and never writes its context', async () => {
  const { scope, flush } = harness('antigravity', 'prepare');
  scope.pendingMessages.splice(0, 1, ...['one', 'two', 'three'].map(routed));
  const dir = mkdtempSync(join(tmpdir(), 'botmux-prewrite-'));
  const daemon = new LarkTurnRecall(dir, 'cli_fixture');
  const worker = new LarkTurnRecall(dir, 'cli_fixture');
  for (const item of scope.pendingMessages) {
    daemon.stage({ sessionId: scope.sessionId, chatId: 'oc_fixture', turnId: item.turnId,
      messageId: item.plainTextPlacement.messageId });
  }
  scope.workerLarkRecall = () => worker;
  scope.isRecallTurnId = isRecallTurnId;
  scope.finishWorkerRecallWrite = loadWorkerFunction('finishWorkerRecallWrite', scope);
  scope.removePromptContextForTurn = vi.fn();
  scope.prepareWorkerTurnInput.mockImplementation(async (_cfg: unknown, id: string) => {
    if (id.endsWith('three')) daemon.recall('oc_fixture', 'om_two');
    return { context: 'context-' + id, replacements: [] };
  });
  try {
    await flush();
    expect(worker.hasConfirmedSubmission(scope.sessionId, 'trg_proposal_one')).toBe(true);
    expect(worker.hasConfirmedSubmission(scope.sessionId, 'trg_proposal_three')).toBe(true);
    expect(worker.hasConfirmedSubmission(scope.sessionId, 'trg_proposal_two')).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  const text = scope.cliAdapter.writeInput.mock.calls[0][1];
  expect(text).toContain('om_one');
  expect(text).toContain('om_three');
  expect(text).not.toContain('two');
  expect(scope.emitTurnTerminal).toHaveBeenCalledWith('trg_proposal_two', 'cancelled', 'lark_message_recalled');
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

it('vetoes the stale paste and restores the remaining inputs when a member is cancelled during precheck', async () => {
  const { scope, flush } = harness('antigravity', 'prepare');
  scope.pendingMessages.splice(0, 1, ...['one', 'two', 'three'].map(routed));
  Object.assign(scope, {
    initPromptMaterialized: true, noteCancelledQueuedTurn: (id: string) => scope.cancelledQueuedTurnIds.add(id),
    turnInputCommitDeferredForMaterialization: new WeakSet(), discardRestoredUnsentInput: vi.fn(),
    remoteRunnerRecoveredTurnIdentity: undefined, rpcTurnMayHaveBeenSubmitted: () => false, flushPending: vi.fn(),
  });
  const cancel = loadWorkerFunction('handleQueuedTurnCancel', scope);
  const writes: string[] = [];
  scope.cliAdapter.writeInputDefersPreparation = true;
  scope.cliAdapter.writeInput.mockImplementation(async (_pty: unknown, text: string, context: any) => {
    if (text.includes('om_two')) cancel('cancel', 'trg_proposal_two');
    if (!context.beforeSubmit()) return { submitted: false, submissionDisposition: 'untouched' };
    writes.push(text);
    return { submitted: true };
  });
  await flush();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatch(/om_one[\s\S]*om_three/);
  expect(writes[0]).not.toContain('om_two');
  expect(scope.prewriteBatches.members('trg_proposal_one')).toEqual(['trg_proposal_three']);
});

it('keeps conflicting reply roots separate even when both proposals suppress automatic replies', () => {
  const first = routed('first');
  const next = routed('next');
  if (typeof next.plainTextPlacement === 'object') next.plainTextPlacement.root = 'om_other';
  const pending = [next, routed('third')];
  new PrewriteBatches().coalesce(first, pending, () => 'silent', available);
  expect(pending).toHaveLength(2);
  expect(first.content).not.toContain('om_next');
});

it('keeps a routed input when the active turn closes during the Antigravity precheck', async () => {
  const { scope, flush } = harness('antigravity', 'prepare');
  scope.pendingMessages.splice(0, 1, routed('last'));
  scope.isPromptReady = false;
  scope.currentBotmuxTurnId = 'om_active';
  scope.activeTurnAuthority.reserve({ turnId: 'om_active' });
  scope.activeTurnAuthority.markStarted({ turnId: 'om_active' });
  scope.usesAdapterActiveTurnSteer = () => true;
  scope.adapterPromptMaySteer = () => !!scope.currentBotmuxTurnId;
  scope.appendAbsorbedReplyNote = vi.fn();
  scope.cliAdapter.writeInputDefersPreparation = true;
  const writes: string[] = [];
  scope.cliAdapter.writeInput.mockImplementation(async (_pty: unknown, text: string, context: any) => {
    scope.activeTurnAuthority.releaseExact({ turnId: 'om_active' });
    scope.currentBotmuxTurnId = undefined;
    if (!context.beforeSubmit()) return { submitted: false, submissionDisposition: 'untouched' };
    writes.push(text);
    return { submitted: true };
  });
  await flush();
  expect(scope.appendAbsorbedReplyNote).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
  expect(scope.pendingMessages).toHaveLength(1);
  scope.isPromptReady = true;
  await flush();
  expect(writes).toEqual([routed('last').content]);
  expect(scope.pendingMessages).toHaveLength(0);
});

async function finishDuringPreparation(mode: 'idle' | 'other-thread' | 'no-edge' | 'blocked' | 'cancel' | 'recall', cliId = 'antigravity') {
  const { scope, flush } = harness(cliId, 'prepare');
  const turnId = 'trg_running';
  const retry = vi.fn((run: () => void) => {
    // Bound a broken retry loop so it fails the assertion instead of hanging the suite.
    if (retry.mock.calls.length > 1) return;
    if (mode === 'recall') scope.workerLarkRecall = () => ({
      bindUnwrittenInputToCurrentRoute: () => true, recalledInput: () => ['om_first'],
    });
    queueMicrotask(run);
  });
  Object.assign(scope, {
    currentBotmuxTurnId: turnId, isPromptReady: false, promptReadyEdges: 7, promptReadinessRevision: 1,
    currentTurnHasFinalEvidence: () => false, programStatusBlockedHoldsTypeAhead: () => false,
    privateTurnBlocksSuccessor: () => false, isDutyTurn: () => false, queueMicrotask: retry,
    appendAbsorbedReplyNote: vi.fn(),
  });
  scope.usesAdapterActiveTurnSteer = loadWorkerFunction('usesAdapterActiveTurnSteer', scope);
  scope.adapterPromptMaySteer = loadWorkerFunction('adapterPromptMaySteer', scope);
  scope.activeTurnAuthority.reserve({ turnId });
  scope.activeTurnAuthority.markStarted({ turnId });
  scope.prepareWorkerTurnInput.mockImplementationOnce(async () => {
    expect(scope.isFlushing).toBe(true);
    scope.activeTurnAuthority.releaseExact({ turnId });
    scope.currentBotmuxTurnId = undefined;
    scope.isPromptReady = true;
    if (mode !== 'no-edge') scope.promptReadyEdges++;
    await flush();
    expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
    if (mode === 'blocked') scope.hookReviewHoldsQueuedWrite = () => true;
    if (mode === 'cancel') {
      Object.assign(scope, {
        initPromptMaterialized: true, noteCancelledQueuedTurn: (id: string) => scope.cancelledQueuedTurnIds.add(id),
        turnInputCommitDeferredForMaterialization: new WeakSet(), discardRestoredUnsentInput: vi.fn(),
        remoteRunnerRecoveredTurnIdentity: undefined, rpcTurnMayHaveBeenSubmitted: () => false,
      });
      loadWorkerFunction('handleQueuedTurnCancel', scope)('cancel', 'om_first');
    }
    if (mode === 'other-thread') scope.pendingMessages.push({
      ...message('second'), plainTextPlacement: plainTextPlacement({ ...origin, threadId: 'other' }),
    });
    return { context: '', replacements: [] };
  });
  await flush();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(scope.prepareWorkerTurnInput).toHaveBeenCalled();
  expect(scope.isFlushing).toBe(false);
  return { scope, retry };
}

it.each(['antigravity', 'generic'])('%s drains a single stranded input on a lost idle edge', async cliId => {
  const { scope, retry } = await finishDuringPreparation('idle', cliId);
  expect(scope.cliAdapter.writeInput.mock.calls.map((call: unknown[]) => call[1])).toEqual(['first']);
  expect(scope.pendingMessages).toEqual([]);
  expect(retry).toHaveBeenCalledTimes(1);
});

it('does not merge another thread on idle retry', async () => {
  const { scope } = await finishDuringPreparation('other-thread');
  expect(scope.cliAdapter.writeInput.mock.calls.map((call: unknown[]) => call[1])).toEqual(['first']);
  expect(scope.pendingMessages.map((item: PendingCliInput) => item.turnId)).toEqual(['om_second']);
});

it.each(['no-edge', 'blocked'] as const)('does not spin after steer admission expires (%s)', async mode => {
  const { scope, retry } = await finishDuringPreparation(mode);
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
  expect(scope.pendingMessages[0].turnId).toBe('om_first');
  expect(retry).toHaveBeenCalledTimes(mode === 'blocked' ? 1 : 0);
});

it('does not resend a turn cancelled during the idle transition', async () => {
  const { scope } = await finishDuringPreparation('cancel');
  expect(scope.pendingMessages).toEqual([]);
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
});

it('checks for recall again between unlock and the idle retry', async () => {
  const { scope } = await finishDuringPreparation('recall');
  expect(scope.emitTurnTerminal).toHaveBeenCalledWith('om_first', 'cancelled', 'lark_message_recalled', undefined);
  expect(scope.pendingMessages).toEqual([]);
  expect(scope.cliAdapter.writeInput).not.toHaveBeenCalled();
});
