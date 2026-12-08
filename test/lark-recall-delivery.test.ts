import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { LarkTurnRecall, isRecallTurnId, larkRecallNoticeRequest, recalledLarkInput } from '../src/services/lark-turn-recall.js';
import { prepareCodexAppDispatch, cancelCodexAppDispatch } from '../src/utils/codex-app-dispatch-ledger.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { freezeTurnHook, readTurnHook } from '../src/core/plugins/turn-input/store.js';
import { applyTurnInput, parseTurnInputResult, redactRecalledTurnInput } from '../src/core/plugins/turn-input/contract.js';

const scratchDirs: string[] = [];
function scratch() {
  const root = process.env.BOTMUX_TEST_SCRATCH ?? tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'recall-delivery-'));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function loadRecallHelpers(scope: Record<string, unknown>) {
  Object.assign(scope, { isRecallTurnId, LarkTurnRecall, redactRecalledTurnInput });
  for (const name of ['workerRecallPlaceholders', 'mayWriteWorkerRecall', 'finishWorkerRecallWrite', 'redactWorkerTurnInput']) {
    scope[name] = loadWorkerFunction(name, scope);
  }
}

function staged(sessionId: string, turnId: string) {
  const dir = scratch();
  const store = new LarkTurnRecall(dir, 'cli_fixture');
  const input = { chatId: 'oc_review', messageId: 'om_test', sessionId, turnId };
  store.stage(input);
  return { store, input, recall: () => store.recall(input.chatId, input.messageId) };
}

it('leaves no prepared structured dispatch after a pre-write recall', async () => {
  const { scope, flush } = workerSubmitHarness();
  const head = scope.pendingMessages[0];
  const { store, recall } = staged(scope.sessionId, head.turnId);
  Object.assign(head, { codexAppInput: { text: 'secret', clientUserMessageId: head.turnId }, codexAppDispatchId: 'dispatch' });
  let ledger: any[] = [{ dispatchId: head.codexAppDispatchId, turnId: head.turnId,
    dispatchAttempt: head.dispatchAttempt, state: 'accepted' }];
  const writeStructuredInput = vi.fn();
  const terminals: unknown[] = [];
  Object.assign(scope, {
    codexAppRuntimeTypeAheadReady: () => true,
    workerLarkRecall: () => store, recalledLarkInput, removePromptContextForTurn: vi.fn(),
    lastInitConfig: { cliId: 'codex-app' }, isCodexAppCliId: () => true,
    cliAdapter: { id: 'codex-app', writeStructuredInput, reliableTurnTerminal: true },
    codexAppTurnDispatchQueue: { reserve: () => ({ handle: 1 }), cancelExact: () => true },
    codexAppTurnLiveness: { begin: () => 1, cancelExact: () => ({ cancelled: true }), hasActiveTurn: () => false },
    codexAppReadyAuthority: { beginWork() {}, armLatePromptRecovery() {} },
    requestCodexAppDispatchTransition: async (operation: string, [entry]: any[]) => {
      const transition = operation === 'submit' ? prepareCodexAppDispatch : cancelCodexAppDispatch;
      const result = transition(ledger, entry);
      if (result.ok) ledger = result.ledger;
      if (operation === 'submit') recall();
      return result.ok;
    },
    emitTurnTerminal: (...args: unknown[]) => terminals.push(args),
    codexAppRecoveredDispatches: [],
  });
  loadRecallHelpers(scope);
  await flush();
  expect(writeStructuredInput).not.toHaveBeenCalled();
  expect(terminals).toContainEqual([head.turnId, 'cancelled', 'lark_message_recalled', head.dispatchAttempt]);
  expect(ledger.find(row => row.state === 'prepared')).toBeUndefined();
});

it('vetoes adopted Claude Enter if recall arrives during the owned paste', async () => {
  vi.useFakeTimers();
  try {
    const { store, recall, input } = staged('adopted', 'original');
    const keys: string[] = [];
    const backend = {
      write() {},
      sendText: () => { recall(); return true; },
      sendSpecialKeys: (key: string) => { keys.push(key); return true; },
    };
    const scope = {
      cliAdapter: createClaudeCodeAdapter(), lastInitConfig: { cliId: 'claude-code', adoptMode: true },
      adoptWriteFenceIsCurrent: () => true, adoptComposerConflict: () => undefined,
      workerLarkRecall: () => store, sessionId: input.sessionId, recalledLarkInput,
      cliSpawnGeneration: 1, emitTurnTerminal: vi.fn(),
      isStartupComposerVerifiedReadyForProgramStatusFallback: () => false,
      rememberTurnLinkRefMode() {}, usageLimitTracker: { beginTurn: () => 1 },
      currentUsageLimitSnapshot() {}, setCaptureIdentity() {}, markActiveTurnStarted() {},
      markTurnExecutionStart() {}, beginCliWriteCycle() {}, writeCliPidMarker() {},
      publishSandboxRelayCapability() {}, codexBridgeFallbackActive: () => false,
      isStructuredBridgeAdoptInputCli: () => false, adapterInputHandle: (handle: unknown) => handle,
      runAmbiguousSubmissionTransaction: async (_handle: unknown, write: () => Promise<void>, _confirm: unknown, prepare: () => void) => {
        prepare();
        return { result: await write() };
      },
    };
    loadRecallHelpers(scope);
    const run = loadWorkerFunction<(...args: any[]) => Promise<string>>('writeAdoptMessage', scope);
    const result = run('withdrawn text', input.turnId, undefined, undefined, undefined, undefined, undefined, { backend });
    await vi.advanceTimersByTimeAsync(250);
    expect(await result).toBe('refused-before-write');
    expect(await run('next', 'trg_bridge', undefined, undefined, undefined, undefined, undefined, { backend }))
      .toBe('stale-before-write');
    expect(keys).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('managed Claude vetoes Enter and keeps successors off the owned draft', async () => {
  vi.useFakeTimers();
  try {
    const { scope, flush } = workerSubmitHarness();
    const head = scope.pendingMessages[0];
    delete head.dispatchAttempt;
    const { store, recall, input } = staged(scope.sessionId, head.turnId);
    const terminals: unknown[] = [];
    const keys: string[] = [];
    const pastes: string[] = [];
    const adapter = createClaudeCodeAdapter();
    let composerEmpty = true;
    Object.assign(scope, {
      workerLarkRecall: (cfg: unknown, id: string) => id === input.turnId ? store : undefined,
      recalledLarkInput, removePromptContextForTurn: vi.fn(),
      lastInitConfig: { cliId: 'claude-code' },
      usesClaudeForegroundFifo: () => true,
      log: console.log,
      shortCorrelationId: (id: string) => id,
      stampMojoTurnMark() {},
      backgroundTaskTracker: { hasQueuedTaskWake: () => false, backgroundWait: () => 0 },
      isStartupComposerVerifiedReadyForProgramStatusFallback: () => composerEmpty,
      codexBridgeFallbackActive: () => false,
      emitTurnTerminal: (...args: unknown[]) => terminals.push(args),
      cliAdapter: { ...adapter, settleInputBox: undefined },
      backend: {
        write() {},
        sendBracketedPaste: (text: string) => { pastes.push(text); composerEmpty = false; recall(); return true; },
        sendSpecialKeys: (key: string) => { keys.push(key); return true; },
      },
    });
    const result = flush();
    await vi.runAllTimersAsync();
    await result;
    expect(pastes).toEqual([head.content]);
    expect(keys).toEqual([]);
    expect(terminals).toContainEqual([head.turnId, 'cancelled', 'lark_message_recalled', head.dispatchAttempt]);
    scope.pendingMessages.push({ turnId: 'trg_bridge', content: 'bridge input' });
    scope.isPromptReady = true;
    await flush();
    expect(pastes).toEqual([head.content]);
    expect(keys).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('an exact replay cannot deliver a before-commit placeholder after original delivery', async () => {
  const { scope, flush } = workerSubmitHarness();
  const item = scope.pendingMessages[0];
  const { store, recall } = staged(scope.sessionId, item.turnId);
  const texts: string[] = [];
  Object.assign(scope, {
    workerLarkRecall: () => store, recalledLarkInput, removePromptContextForTurn: vi.fn(),
  });
  loadRecallHelpers(scope);
  scope.cliAdapter.writeInput = async (_backend: unknown, content: string) => {
    texts.push(content);
    return { submitted: true };
  };
  await flush();
  expect(texts).toEqual([item.content]);
  recall();
  // New worker generation has no in-memory ownership state and receives the same envelope.
  const fresh = workerSubmitHarness();
  Object.assign(fresh.scope, {
    workerLarkRecall: () => store, recalledLarkInput, removePromptContextForTurn: vi.fn(),
  });
  loadRecallHelpers(fresh.scope);
  fresh.scope.cliAdapter.writeInput = scope.cliAdapter.writeInput;
  await fresh.flush();
  expect(texts).toEqual([item.content]);
});

it.each(['trg_bridge', 'sched_test:run'])('recall state leaves source-free %s intact', async turnId => {
  const { scope, flush } = workerSubmitHarness();
  const unrelated = staged(scope.sessionId, 'another-turn');
  unrelated.recall();
  scope.pendingMessages[0].turnId = turnId;
  scope.workerLarkRecall = (_cfg: unknown, id: string) =>
    unrelated.store.hasInput(scope.sessionId, id) ? unrelated.store : undefined;
  const write = vi.fn(async () => ({ submitted: true }));
  scope.cliAdapter.writeInput = write;
  scope.requestScheduledWriteAdmission = async () => 'allow';
  await flush();
  expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0][1]).toBe('payload');
});

it('a frozen router attachment does not replay withdrawn text in an unrelated turn', async () => {
  const dir = scratch();
  const turn = { appId: 'cli_fixture', sessionId: 'session', turnId: 'other-turn' };
  const prior = '<plugin_context><section provider="group-router-events" label="history" feishu_sources="om_test">original attachment</section>'
    + '<section provider="group-router-events" label="history" feishu_sources="om_safe">unrelated attachment</section></plugin_context>';
  freezeTurnHook(dir, turn, 'input', JSON.stringify({ context: prior, replacements: [
    { original: 'history with recalled source', replacement: 'read withdrawn file', feishuSourceMessageIds: ['om_test'] },
  ] }));
  const store = new LarkTurnRecall(dir, turn.appId);
  store.recall('oc_review', 'om_test');
  const scope: Record<string, unknown> = {
    config: { session: { dataDir: dir } }, readTurnHook, parseTurnInputResult,
    EMPTY_TURN_INPUT: { context: '', replacements: [] },
    TURN_INPUT_UNAVAILABLE: 'unavailable',
  };
  loadRecallHelpers(scope);
  const prepare = loadWorkerFunction<(...args: any[]) => Promise<ReturnType<typeof parseTurnInputResult>>>('prepareWorkerTurnInput', scope);
  const result = await prepare({
    pluginTurnContext: 'replay', larkAppId: turn.appId, sessionId: turn.sessionId, chatId: 'oc_review',
  }, turn.turnId, undefined, 'unrelated prompt');
  const prompt = applyTurnInput('history with recalled source\n\nunrelated prompt', result!);
  expect(prompt).not.toContain('original attachment');
  expect(prompt).not.toContain('read withdrawn file');
  expect(prompt).not.toContain('history with recalled source');
  expect(prompt).toContain('unrelated attachment');
  expect(prompt).toContain('unrelated prompt');
});

it('settles a notice at the native write and suppresses its replay in a replacement worker', async () => {
  const { scope, flush } = workerSubmitHarness();
  const { store, input, recall } = staged(scope.sessionId, 'original');
  store.commitInput(input.sessionId, input.turnId);
  recall();
  const [notice] = store.pendingNotices([input.sessionId]);
  const content = larkRecallNoticeRequest(notice!).instruction!;
  const item = { turnId: notice!.id, content };
  scope.pendingMessages.splice(0, 1, item);
  Object.assign(scope, { workerLarkRecall: () => store, bridgeJsonlPath: undefined });
  loadRecallHelpers(scope);
  scope.cliAdapter.writeInput = vi.fn(async () => {
    expect(store.canConsume(input.sessionId, notice!.id)).toBe(true);
    return { submitted: true };
  });

  await flush();

  expect(scope.cliAdapter.writeInput).toHaveBeenCalledOnce();
  expect(store.pendingNotices([input.sessionId])).toEqual([]);
  const replacement = workerSubmitHarness();
  replacement.scope.pendingMessages.splice(0, 1, item);
  Object.assign(replacement.scope, { workerLarkRecall: () => store, bridgeJsonlPath: undefined });
  loadRecallHelpers(replacement.scope);
  await replacement.flush();
  expect(replacement.scope.cliAdapter.writeInput).not.toHaveBeenCalled();
});
