import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {}, WSClient: class {} }));

import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { submitCliInput, type InputTransport } from '../src/adapters/cli/input-transport.js';
import { registerBot } from '../src/bot-registry.js';
import { allowsAbsorbedMemberReply, workerReplyRouteFor } from '../src/core/absorbed-reply-dispatch.js';
import {
  SILENT_REPLY_ROUTE,
  absorbedReplyFollowUpPrompt,
  absorbedReplyNote,
  needsSeparateAbsorbedAnswer,
  type AbsorbedReplyRoute,
} from '../src/core/absorbed-reply-route.js';
import { absorbedMemberForReply, type AncestorSessionContext } from '../src/core/session-marker.js';
import { normalizeCommandText, readClaudeFramedComposer } from '../src/core/startup-command-recovery.js';
import { recordTriggerFailureSuppression } from '../src/core/trigger-final-suppression.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_setupWorkerHandlers, initWorkerPool } from '../src/core/worker-pool.js';
import {
  advanceClaudeQuota,
  claudeQuotaRetryReady,
  type ClaudeQuotaEpisode,
  type ClaudeQuotaRecovery,
  type ClaudeQuotaSignal,
} from '../src/services/claude-quota-recovery.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope, type CapturedSessionOrigin } from '../src/services/session-event-scope.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import { BridgeTurnQueue, makeFingerprint } from '../src/services/bridge-turn-queue.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';
import { LarkTurnRecall, isRecallTurnId, recalledLarkInput } from '../src/services/lark-turn-recall.js';
import * as sessionStore from '../src/services/session-store.js';
import type { ScheduledTask, WorkerToDaemon } from '../src/types.js';
import { hasClaudeOwnerComposer, mayShowClaudeOwnerChooser, parseClaudeOwnerScreen } from '../src/utils/claude-account-owner-chooser.js';
import { pendingInputMayFlush } from '../src/utils/pending-input-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const scratchDirs: string[] = [];
function scratch(prefix = 'bmx-unified-blockers-') {
  const root = process.env.BOTMUX_TEST_SCRATCH ?? tmpdir();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, prefix));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createQuotaRecallWorkerHarness(opts: {
  episode: ClaudeQuotaEpisode;
  pendingMessages: Array<Record<string, unknown>>;
  transport?: InputTransport;
  foregroundReady?: boolean;
  screenRaw?: string;
}) {
  const dir = scratch();
  const store = new LarkTurnRecall(dir, 'cli_fixture');
  const { scope, flush } = workerSubmitHarness();
  const terminals: unknown[][] = [];
  const sent: Array<Record<string, unknown>> = [];
  const quotaSignals: ClaudeQuotaSignal[] = [];
  const keys: string[] = [];
  const pastes: string[] = [];
  const escActions: string[] = [];
  const admissionCalls: string[] = [];
  let daemonState: ClaudeQuotaRecovery | undefined = { active: structuredClone(opts.episode) };
  let composerEmpty = true;
  let lastPasted = '';
  let screenRaw = opts.screenRaw ?? '────────────────────\n❯ \n────────────────────\n';

  const adapter = createClaudeCodeAdapter();
  scope.pendingMessages.splice(0, scope.pendingMessages.length, ...opts.pendingMessages);
  scope.lastInitConfig = { cliId: 'claude-code', larkAppId: 'cli_fixture', chatId: 'oc_review' };
  scope.cliAdapter = { ...adapter, settleInputBox: undefined };
  scope.claudeQuotaRuntime = 'worker-test:1';
  scope.claudeLimitEvidenceAfterMs = opts.episode.at;
  scope.claudeQuotaState = structuredClone(daemonState);
  scope.claudeQuotaRefusalPending = false;
  scope.claudeLimitRecoveryRevision = 0;
  scope.ownerChooserPermit = undefined;
  scope.ownerChooserMenuRequest = undefined;
  scope.ownerChooserLastRecoveryRequest = undefined;
  scope.ownerChooserReleasedClaim = undefined;
  scope.ownerChooserNotices = undefined;
  scope.ownerChooserViewportChecks = 0;
  scope.ownerChooserHoldLogged = false;
  scope.ownerChooserRunGeneration = -1;
  scope.ownerChooserFailedGeneration = -1;
  scope.ownerChooserDriver = null;
  scope.ownerChooserCheckTimer = null;
  scope.ownerChooserLoginProbe = undefined;
  scope.ownerChooserLoginProbePending = false;
  scope.ownerChooserCurrentLogin = undefined;
  scope.ownerChooserLastLogin = undefined;
  scope.ownerChooserProbe = undefined;
  scope.ownerChooserProbeTimer = null;
  scope.ownerChooserProbeIntent = undefined;
  scope.ownerChooserProbeChild = undefined;
  scope.nativeInputBlockLogged = false;
  scope.claudeQuotaSurvivingCli = false;
  scope.bridgeJsonlPath = undefined;
  scope.turnReplyRoutes = new Map<string, AbsorbedReplyRoute>();
  scope.TURN_REPLY_ROUTES_MAX = 512;
  scope.absorbedReplyFollowUpPending = new Set<string>();
  scope.discardedUnwrittenScheduledInputs = new WeakSet<object>();
  scope.restoredUnsentInputs = new Set<object>();
  scope.heldScheduledWrite = undefined;
  scope.unsentInputJournalPath = () => undefined;
  scope.cancelScheduledAdmissionRetry = vi.fn();
  scope.claudeQuotaRetryReady = claudeQuotaRetryReady;
  scope.parseClaudeOwnerScreen = parseClaudeOwnerScreen;
  scope.hasClaudeOwnerComposer = hasClaudeOwnerComposer;
  scope.mayShowClaudeOwnerChooser = mayShowClaudeOwnerChooser;
  scope.randomUUID = randomUUID;
  scope.randomBytes = randomBytes;
  scope.createHash = createHash;
  scope.normalizeCommandText = normalizeCommandText;
  scope.readClaudeFramedComposer = readClaudeFramedComposer;
  scope.isRecallTurnId = isRecallTurnId;
  scope.recalledLarkInput = recalledLarkInput;
  scope.LarkTurnRecall = LarkTurnRecall;
  scope.absorbedReplyFollowUpPrompt = absorbedReplyFollowUpPrompt;
  scope.absorbedReplyNote = absorbedReplyNote;
  scope.needsSeparateAbsorbedAnswer = needsSeparateAbsorbedAnswer;
  scope.submitCliInput = submitCliInput;
  scope.removePromptContextForTurn = vi.fn();
  scope.workerLarkRecall = (_cfg: unknown, id?: string) => (id && store.hasInput(scope.sessionId, id) ? store : undefined);
  scope.usesClaudeForegroundFifo = () => true;
  scope.refreshClaudeSteerReceipts = () => true;
  scope.isolatedClaudeSteerAttempts = new Set();
  scope.claudeSteerAttemptKey = () => 'fixture';
  scope.replayingClaudeSteer = () => undefined;
  scope.claudePromptMaySteer = () => false;
  scope.claudeSteerReceipts = [];
  scope.shortCorrelationId = (id: string) => id;
  scope.stampMojoTurnMark = () => {};
  scope.codexBridgeFallbackActive = () => false;
  scope.ownerChooserEligible = () => true;
  scope.captureBackendScreen = () => screenRaw;
  scope.sendTermActionOnce = (_target: unknown, key: string) => { escActions.push(key); return true; };
  scope.scheduleOwnerChooserCheck = vi.fn();
  scope.flushPendingInjections = vi.fn(async () => {});
  scope.isStartupComposerVerifiedReadyForProgramStatusFallback = () => composerEmpty;
  scope.scheduleClaudeRecallRecovery = vi.fn();
  scope.claudeRecallWriteWasRecorded = () => true;
  scope.unattendedComposerScreen = () => ({
    rows: ['────────────────────', composerEmpty ? '❯ ' : `❯ ${lastPasted}`, '────────────────────'],
  });
  scope.screenRowsText = (rows: string[]) => rows.join('\n');
  scope.recordClaudeInboxWrite = vi.fn();
  scope.fingerprintPromptText = (text: string) => text;
  scope.backgroundTaskTracker = {
    hasQueuedTaskWake: () => false,
    backgroundWait: () => 0,
    noteMainTurn: vi.fn(),
    canStartForegroundTurn: () => true,
    hasOpenForegroundTurn: () => false,
  };
  scope.requestScheduledWriteAdmission = async (item: { turnId?: string }) => {
    admissionCalls.push(item.turnId ?? '');
    return 'allow';
  };
  scope.emitTurnTerminal = (...args: unknown[]) => terminals.push(args);
  scope.send = (msg: Record<string, unknown>) => sent.push(msg);
  scope.sendClaudeQuota = (signal: ClaudeQuotaSignal) => {
    quotaSignals.push(signal);
    daemonState = advanceClaudeQuota(daemonState, signal, Date.now());
  };
  scope.cliInputTransport = opts.transport ? { generation: scope.cliSpawnGeneration, transport: opts.transport } : undefined;
  scope.backend = {
    write() {},
    getChildPid: () => process.pid,
    sendBracketedPaste: (text: string) => { pastes.push(text); lastPasted = text; composerEmpty = false; return true; },
    sendSpecialKeys: (key: string) => { keys.push(key); lastPasted = ''; composerEmpty = true; return true; },
  };

  for (const name of [
    'turnReplyRouteKey',
    'turnReplyRoute',
    'rememberTurnReplyRoute',
    'absorbedInputRecalled',
    'absorbedFollowUpRecalled',
    'workerRecallPlaceholders',
    'mayWriteWorkerRecall',
    'finishWorkerRecallWrite',
    'claudeRecallDraftOwner',
    'claudeRecallDraftFingerprint',
    'claudeRecallAttempt',
    'claudeQuotaBlocksAutomatic',
    'claudeQuotaInputRecalled',
    'claudeQuotaHeadInput',
    'claudeQuotaRecoveryInput',
    'claudeQuotaCanWrite',
    'automaticInputHeldByQuota',
    'noteClaudeQuotaOnce',
    'ownerChooserRunActive',
    'reconcileClaudeQuotaClaim',
    'requestClaudeQuotaRecovery',
    'claudeOwnerChooserHoldsInput',
    'authorizeClaudeQuotaGrant',
    'applyClaudeQuotaState',
    'discardUnwrittenScheduledInput',
  ]) {
    scope[name] = loadWorkerFunction(name, scope);
  }
  if (opts.foregroundReady) {
    scope.isPromptReady = false;
    scope.claudeForegroundRuntime = () => ({ pid: process.pid, birth: 'birth-1', path: '/tmp/fake.jsonl', nativeId: 'native-1' });
    scope.claudeForegroundHold = () => undefined;
    scope.statSafe = () => ({ size: 0, dev: 1, ino: 1 });
    scope.bridgeOffset = 0;
    scope.bridgeIngest = () => {};
    scope.rawInputWriteGeneration = 0;
    scope.enterInputTurn = () => {};
  }

  return {
    scope,
    store,
    flush,
    terminals,
    sent,
    quotaSignals,
    keys,
    pastes,
    escActions,
    admissionCalls,
    getDaemonState: () => daemonState,
    setDaemonState: (next: ClaudeQuotaRecovery | undefined) => { daemonState = next; },
    setComposerEmpty: (v: boolean) => { composerEmpty = v; if (v) lastPasted = ''; },
    setLastPasted: (v: string) => { lastPasted = v; },
    setScreenRaw: (raw: string) => { screenRaw = raw; },
  };
}

describe('B1: quota recovery permit released when recall vetoes before submit', () => {
  it('releases the human permit on Terminal paste-time recall veto so the next human input proceeds', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-1a', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
      claim: { id: 'claim-1a', at: now - 100, turnId: 'om_human1', runtime: 'worker-test:1', changedLogin: 'acct-b' },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_human1', content: 'first human message', trustedCaller: { senderType: 'user' } },
        { turnId: 'om_human2', content: 'second human message', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_human1', sessionId: h.scope.sessionId, turnId: 'om_human1' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_human2', sessionId: h.scope.sessionId, turnId: 'om_human2' });
    h.scope.ownerChooserPermit = { id: 'claim-1a', turnId: 'om_human1', generation: h.scope.cliSpawnGeneration, used: false };
    h.scope.backend.sendBracketedPaste = (text: string) => {
      h.pastes.push(text);
      h.setLastPasted(text);
      h.setComposerEmpty(false);
      if (text.includes('first human message')) h.store.recall('oc_review', 'om_human1');
      return true;
    };

    await h.flush();

    expect(h.keys).toEqual([]);
    expect(h.terminals).toContainEqual(['om_human1', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.quotaSignals).toContainEqual(expect.objectContaining({
      kind: 'released', episodeId: 'ep-1a', claimId: 'claim-1a', requeued: true,
    }));
    expect(h.scope.ownerChooserPermit).toBeUndefined();
    expect(h.getDaemonState()?.active?.claim).toBeUndefined();

    // Sync daemon state back, clear parked draft, grant om_human2, and confirm om_human2 writes.
    h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()));
    h.scope.claudeForegroundParkedDraft = undefined;
    h.setComposerEmpty(true);
    const nextClaim = advanceClaudeQuota(h.getDaemonState(), {
      kind: 'menu', episodeId: 'ep-1a', requestId: 'claim-1a-2', inputTurnId: 'om_human2',
      runtime: 'worker-test:1', login: 'acct-b', canEscape: true,
    }, Date.now());
    expect(nextClaim?.active?.claim?.id).toBe('claim-1a-2');
    h.setDaemonState(nextClaim);
    h.scope.claudeQuotaState = structuredClone(nextClaim);
    h.scope.ownerChooserPermit = { id: 'claim-1a-2', turnId: 'om_human2', generation: h.scope.cliSpawnGeneration, used: false };
    h.scope.isPromptReady = true;
    expect(h.scope.claudeQuotaCanWrite(h.scope.pendingMessages[0])).toBe(true);

    await h.flush();

    expect(h.pastes).toContain('second human message');
    expect(h.keys).toContain('Enter');
  });

  it('releases an automatic permit on Inbox submitAtBoundary recall veto without burning automaticAttempted', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-1b', nativeId: 'native-1', at: now - 10_000,
      limit: { limited: true, kind: 'usage', retryAtMs: now - 1_000, retryLabel: 'now', retryReady: true },
      claim: { id: 'claim-1b', at: now - 100, turnId: 'om_auto1', runtime: 'worker-test:1', automatic: true },
    };
    const socketWrites: string[] = [];
    let onRecallTrigger: (() => void) | undefined;
    const inboxTransport: InputTransport = {
      launch: { id: 'inbox', nonce: 'n', settings: {} },
      supports: () => true,
      register: () => undefined,
      async write(prompt, _isCurrent, onWriteAttempt, submitAtBoundary) {
        onWriteAttempt?.();
        onRecallTrigger?.();
        onRecallTrigger = undefined;
        if (submitAtBoundary) submitAtBoundary(() => { socketWrites.push(prompt); });
        else socketWrites.push(prompt);
        return 'written';
      },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      transport: inboxTransport,
      pendingMessages: [
        { turnId: 'om_auto1', content: 'first auto message' },
        { turnId: 'om_auto2', content: 'second auto message' },
      ],
    });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_auto1', sessionId: h.scope.sessionId, turnId: 'om_auto1' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_auto2', sessionId: h.scope.sessionId, turnId: 'om_auto2' });
    h.scope.ownerChooserPermit = { id: 'claim-1b', turnId: 'om_auto1', generation: h.scope.cliSpawnGeneration, used: false };
    onRecallTrigger = () => h.store.recall('oc_review', 'om_auto1');

    await h.flush();

    expect(socketWrites).toEqual([]);
    expect(h.terminals).toContainEqual(['om_auto1', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.quotaSignals).toContainEqual(expect.objectContaining({
      kind: 'released', episodeId: 'ep-1b', claimId: 'claim-1b', requeued: true,
    }));
    expect(h.scope.ownerChooserPermit).toBeUndefined();
    expect(h.getDaemonState()?.active?.claim).toBeUndefined();
    expect(h.getDaemonState()?.active?.automaticAttempted).toBeUndefined();

    // The single automatic reset attempt is still available for om_auto2.
    const nextClaim = advanceClaudeQuota(h.getDaemonState(), {
      kind: 'menu', episodeId: 'ep-1b', requestId: 'claim-1b-2', inputTurnId: 'om_auto2',
      runtime: 'worker-test:1', automatic: true, canEscape: true,
    }, Date.now());
    expect(nextClaim?.active?.claim).toMatchObject({ id: 'claim-1b-2', turnId: 'om_auto2', automatic: true });
  });

  it('releases the permit on Terminal foregroundReady recall veto at submitClaudeInput', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-1c', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
      claim: { id: 'claim-1c', at: now - 100, turnId: 'om_fg1', runtime: 'worker-test:1', changedLogin: 'acct-b' },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      foregroundReady: true,
      pendingMessages: [{ turnId: 'om_fg1', content: 'fg message', trustedCaller: { senderType: 'user' } }],
    });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_fg1', sessionId: h.scope.sessionId, turnId: 'om_fg1' });
    h.scope.ownerChooserPermit = { id: 'claim-1c', turnId: 'om_fg1', generation: h.scope.cliSpawnGeneration, used: false };
    // Recall right after beforeClaudeEnter runs prepareNormalWrite (when sendClaudeQuota receives attempted).
    const origSendQuota = h.scope.sendClaudeQuota;
    h.scope.sendClaudeQuota = (signal: ClaudeQuotaSignal) => {
      origSendQuota(signal);
      if (signal.kind === 'attempted') h.store.recall('oc_review', 'om_fg1');
    };

    await h.flush();

    expect(h.keys).toEqual([]);
    expect(h.terminals).toContainEqual(['om_fg1', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.quotaSignals).toContainEqual(expect.objectContaining({
      kind: 'released', episodeId: 'ep-1c', claimId: 'claim-1c', requeued: true,
    }));
    expect(h.getDaemonState()?.active?.claim).toBeUndefined();
  });
});

describe('B2: recalled inputs are dropped before quota hold and skipped by recovery selection', () => {
  it('drops a recalled absorbed follow-up immediately during an active quota hold', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-2a', nativeId: 'native-1', at: now - 10_000,
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
    };
    const followUp = {
      turnId: 'om_recalled_fu',
      content: absorbedReplyFollowUpPrompt('om_recalled_fu'),
      noReplay: true,
      absorbedReplyFollowUp: true,
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [followUp],
    });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_recalled_fu', sessionId: h.scope.sessionId, turnId: 'om_recalled_fu' });
    h.scope.absorbedReplyFollowUpPending.add(h.scope.turnReplyRouteKey('om_recalled_fu'));
    h.store.recall('oc_review', 'om_recalled_fu');

    // Recovery selection after reset must not pick the recalled follow-up either.
    const pastResetEpisode = { ...episode, limit: { ...episode.limit, retryReady: true } };
    expect(h.scope.claudeQuotaRecoveryInput(pastResetEpisode, now)).toBeUndefined();

    await h.flush();

    expect(h.scope.pendingMessages).toEqual([]);
    expect(h.terminals).toContainEqual(['om_recalled_fu', 'cancelled', 'lark_message_recalled', undefined]);
  });

  it('skips a recalled single human input during recovery selection and cancels it during quota hold', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-2b', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
    };
    const m1 = { turnId: 'om_m1', content: 'recalled human', trustedCaller: { senderType: 'user' } };
    const m2 = { turnId: 'om_m2', content: 'valid human', trustedCaller: { senderType: 'user' } };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [m1, m2],
    });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_m1', sessionId: h.scope.sessionId, turnId: 'om_m1' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_m2', sessionId: h.scope.sessionId, turnId: 'om_m2' });
    h.store.recall('oc_review', 'om_m1');

    expect(h.scope.claudeQuotaHeadInput()).toBe(m2);
    // Single-turn model: decouple non-automatic login-change probes (available before reset
    // for the valid FIFO head) from the automatic per-reset attempt (only once retryAtMs arrives).
    expect(h.scope.claudeQuotaRecoveryInput(episode, now)).toEqual({ input: m2, automatic: false });
    expect(h.scope.claudeQuotaRecoveryInput(episode, now + 60_000)).toEqual({ input: m2, automatic: true });

    await h.flush();

    expect(h.terminals).toContainEqual(['om_m1', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.scope.pendingMessages).toEqual([m2]);
    expect(h.pastes).toEqual([]);
    expect(h.keys).toEqual([]);
  });
});

describe('B3: absorbed reply treats Router proposals and native IM messages identically', () => {
  function makeSession(): DaemonSession {
    return {
      larkAppId: 'cli_app', chatId: 'oc_chat', scope: 'thread', chatType: 'group',
      session: {
        sessionId: 'sid_1', larkAppId: 'cli_app', chatId: 'oc_chat', rootMessageId: 'om_root', scope: 'thread',
        turnReplyContexts: {
          om_native: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: 'om_native' },
          trg_router_1: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: 'om_router_msg' },
          trg_quiet_1: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: 'om_quiet_msg' },
        },
      },
    } as unknown as DaemonSession;
  }

  it('gives Router proposals needsReply and replySourceMessageId just like native turns, while keeping silent turns silent', () => {
    const ds = makeSession();
    recordTriggerFailureSuppression(ds, 'trg_quiet_1');

    const nativeRoute = workerReplyRouteFor(ds, 'om_native');
    const routerRoute = workerReplyRouteFor(ds, 'trg_router_1');
    const quietRoute = workerReplyRouteFor(ds, 'trg_quiet_1');
    const internalRoute = workerReplyRouteFor(ds, 'trg_internal_no_source');

    expect(nativeRoute).toEqual({ replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_native' });
    expect(routerRoute).toEqual({ replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_router_msg' });
    expect(quietRoute).toEqual({ replyRoute: SILENT_REPLY_ROUTE });
    // Single-turn model: any non-silent turn with a visible destination gets needsReply even without om_ sourceMessageId.
    expect(internalRoute.needsReply).toBe(true);
    expect(internalRoute.replySourceMessageId).toBeUndefined();

    expect(allowsAbsorbedMemberReply(ds, { sessionId: 'sid_1', turnId: 'trg_router_1', absorbedHost: { turnId: 'trg_quiet_1' } })).toBe(true);
    expect(allowsAbsorbedMemberReply(ds, { sessionId: 'sid_1', turnId: 'trg_quiet_1', absorbedHost: { turnId: 'trg_host' } })).toBe(false);
  });

  it('uses replySourceMessageId for absorbedReplyNote, follow-up prompt, recall check, and CLI --quote resolution', () => {
    const dir = scratch();
    const store = new LarkTurnRecall(dir, 'cli_fixture');
    const sessionId = 'sid_1';
    store.stage({ chatId: 'oc_chat', messageId: 'om_router_msg', sessionId, turnId: 'trg_router_1' });
    const pendingMessages: Array<Record<string, unknown>> = [];
    const scope: Record<string, unknown> = {
      sessionId,
      lastInitConfig: { larkAppId: 'cli_fixture', chatId: 'oc_chat' },
      turnReplyRoutes: new Map<string, AbsorbedReplyRoute>(),
      TURN_REPLY_ROUTES_MAX: 512,
      absorbedReplyFollowUpPending: new Set<string>(),
      queuedTypeAheadTurns: [],
      pendingMessages,
      needsSeparateAbsorbedAnswer,
      absorbedReplyNote,
      absorbedReplyFollowUpPrompt,
      workerLarkRecall: (_cfg: unknown, id?: string) => (id && store.hasInput(sessionId, id) ? store : undefined),
      rekeyPromptContextWithFallback: ({ nextPtyText }: { nextPtyText: string }) => ({ content: nextPtyText }),
      emitTurnTerminal: vi.fn(),
      flushPending: async () => {},
      log: () => {},
    };
    for (const name of [
      'turnReplyRouteKey',
      'turnReplyRoute',
      'rememberTurnReplyRoute',
      'absorbedInputRecalled',
      'absorbedInputNeedsOwnAnswer',
      'appendAbsorbedReplyNote',
      'queueAbsorbedReplyFollowUp',
      'absorbedFollowUpRecalled',
    ]) {
      scope[name] = loadWorkerFunction(name, scope);
    }

    scope.rememberTurnReplyRoute({ turnId: 'trg_host', replyRoute: SILENT_REPLY_ROUTE });
    scope.rememberTurnReplyRoute({
      turnId: 'trg_router_1',
      replyRoute: 'thread:om_root',
      needsReply: true,
      replySourceMessageId: 'om_router_msg',
    });

    const item = { turnId: 'trg_router_1', content: 'router user question' };
    scope.appendAbsorbedReplyNote(item, { turnId: 'trg_host' });
    expect(item.content).toContain('<botmux_absorbed_reply>');
    expect(item.content).toContain('botmux send --quote om_router_msg --response-kind final');

    // CLI `--quote om_router_msg` resolves back to the absorbed Router turnId `trg_router_1`.
    const marker: AncestorSessionContext = {
      sessionId: 'sid_1',
      turnId: 'trg_host',
      queuedTurns: [{ turnId: 'trg_router_1', inputConsumed: true, absorbedIntoTurnId: 'trg_host' }],
    };
    expect(
      absorbedMemberForReply(marker, 'om_router_msg', id => (id === 'trg_router_1' ? 'om_router_msg' : undefined)),
    ).toMatchObject({ turnId: 'trg_router_1' });

    // Follow-up prompt names the Feishu message id and still detects recall on `trg_router_1`.
    scope.queueAbsorbedReplyFollowUp({ turnId: 'trg_router_1' });
    expect(pendingMessages).toHaveLength(1);
    expect(pendingMessages[0]!.content).toContain('om_router_msg');
    store.recall('oc_chat', 'om_router_msg');
    expect(scope.absorbedFollowUpRecalled(pendingMessages[0])).toBe(true);
  });

  it('selects the strict FIFO non-recalled head in claudeQuotaHeadInput regardless of sender or turn prefix', () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-3c', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
    };
    const delegatedHuman = { turnId: 'trg_human_im', content: 'human question', trustedCaller: { senderType: 'user' } };
    const botTurn = { turnId: 'trg_bot_im', content: 'bot msg', trustedCaller: { senderType: 'bot' } };
    const scheduleTurn = { turnId: 'schedule:a1b2c3d4:run1', content: 'sched', trustedCaller: { senderType: 'user', source: 'schedule_creator' } };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [scheduleTurn, botTurn, delegatedHuman],
    });
    h.scope.rememberTurnReplyRoute({
      turnId: 'trg_human_im', replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_human_im',
    });
    h.scope.rememberTurnReplyRoute({
      turnId: 'trg_bot_im', replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_bot_im',
    });
    expect(h.scope.claudeQuotaHeadInput()).toBe(scheduleTurn);
  });
});

describe('B4: disabled scheduled head after quota reset is rejected and discarded so the next schedule runs', () => {
  it('daemon marks rejectedScheduledTurnId only on reject (not retain) and worker advances to the valid schedule', async () => {
    vi.useFakeTimers();
    try {
      const app = 'claude-quota-b4-test';
      const disabledTaskId = 'd1b2c3d4';
      const validTaskId = 'e1b2c3d4';
      const turnDisabled = `schedule:${disabledTaskId}:11111111-1234-1234-1234-123456789abc`;
      const turnValid = `schedule:${validTaskId}:22222222-1234-1234-1234-123456789abc`;
      const tasks: Record<string, ScheduledTask> = {
        [disabledTaskId]: { id: disabledTaskId, larkAppId: app, enabled: false, lastRunId: 'run-1' } as ScheduledTask,
        [validTaskId]: { id: validTaskId, larkAppId: app, enabled: true, lastRunId: 'run-2' } as ScheduledTask,
      };
      sessionStore.init(app);
      registerBot({ larkAppId: app, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_fixture'], disableStreamingCard: true });
      const reply = vi.fn(async () => 'om_fixture_reply');
      let exposeTaskLoader = true;
      initWorkerPool({
        sessionReply: reply,
        loadScheduledTaskForInput: (_appId, id) => (exposeTaskLoader ? tasks[id] : undefined),
        getSessionWorkingDir: () => process.cwd(),
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });
      const session = sessionStore.createSession('oc_fixture', 'om_fixture', 'fixture', 'group', 'chat');
      session.scheduledRuns = {
        [turnDisabled]: { taskId: disabledTaskId, runId: 'run-1', turnId: turnDisabled, trigger: 'scheduler', silent: true },
        [turnValid]: { taskId: validTaskId, runId: 'run-2', turnId: turnValid, trigger: 'scheduler', silent: true },
      };
      session.workerGeneration = 1;

      const sentToWorker: Array<Record<string, unknown>> = [];
      const daemonWorker = Object.assign(new EventEmitter(), {
        killed: false,
        send: vi.fn((msg: Record<string, unknown>) => { sentToWorker.push(msg); }),
        kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
      });
      const ds = {
        larkAppId: app, chatId: 'oc_fixture', scope: 'chat', workerPort: 9999,
        worker: daemonWorker, workerGeneration: 1, session,
      } as unknown as DaemonSession;
      __testOnly_setupWorkerHandlers(ds, daemonWorker as any, undefined, 1);
      const daemonReceive = async (msg: WorkerToDaemon) => {
        for (const listener of daemonWorker.listeners('message')) await listener(msg);
      };

      const at = Date.now();
      await daemonReceive({
        type: 'claude_quota',
        signal: {
          kind: 'refused',
          refusal: {
            id: 'ep-b4', nativeId: 'native', at,
            limit: { limited: true, kind: 'usage', retryAtMs: at + 5_000, retryLabel: '5pm', retryReady: false },
          },
        },
        turnId: turnDisabled,
      });
      await vi.advanceTimersByTimeAsync(5_100);
      sentToWorker.length = 0;

      // Wire the real worker-side recovery functions to the daemon handler.
      const h = createQuotaRecallWorkerHarness({
        episode: structuredClone(session.claudeQuotaRecovery!.active!),
        pendingMessages: [
          { turnId: turnDisabled, content: 'disabled scheduled run', scheduledRun: { taskId: disabledTaskId, runId: 'run-1', turnId: turnDisabled, trigger: 'scheduler' } },
          { turnId: turnValid, content: 'valid scheduled run', scheduledRun: { taskId: validTaskId, runId: 'run-2', turnId: turnValid, trigger: 'scheduler' } },
        ],
      });
      const pendingDaemonSignals: Array<{ signal: ClaudeQuotaSignal; turnId?: string }> = [];
      h.scope.sendClaudeQuota = (signal: ClaudeQuotaSignal, turnId?: string) => {
        h.quotaSignals.push(signal);
        pendingDaemonSignals.push({ signal, turnId });
      };

      // Round 1: worker asks for disabled head -> daemon rejects with rejectedScheduledTurnId.
      h.scope.claudeOwnerChooserHoldsInput('Screen');
      expect(pendingDaemonSignals).toHaveLength(1);
      expect(pendingDaemonSignals[0]!.signal).toMatchObject({ kind: 'menu', inputTurnId: turnDisabled, automatic: true });

      const sig1 = pendingDaemonSignals.shift()!;
      await daemonReceive({ type: 'claude_quota', signal: sig1.signal, turnId: sig1.turnId });
      const reply1 = sentToWorker.find(msg => msg.type === 'claude_quota_state' && msg.requestId === (sig1.signal as any).requestId);
      expect(reply1).toMatchObject({ type: 'claude_quota_state', rejectedScheduledTurnId: turnDisabled });
      expect((reply1?.state as ClaudeQuotaRecovery | undefined)?.active?.claim).toBeUndefined();

      // Worker applies daemon state -> discards disabled head & clears last recovery request.
      h.scope.applyClaudeQuotaState(reply1!.state, reply1!.requestId, reply1!.rejectedScheduledTurnId);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual([turnValid]);
      expect(h.sent).toContainEqual(expect.objectContaining({ type: 'turn_input_rejected', turnId: turnDisabled }));

      // Round 2: worker asks for valid head -> daemon grants the single automatic recovery claim.
      h.scope.claudeOwnerChooserHoldsInput('Screen');
      expect(pendingDaemonSignals).toHaveLength(1);
      expect(pendingDaemonSignals[0]!.signal).toMatchObject({ kind: 'menu', inputTurnId: turnValid, automatic: true });

      const sig2 = pendingDaemonSignals.shift()!;
      await daemonReceive({ type: 'claude_quota', signal: sig2.signal, turnId: sig2.turnId });
      const reply2 = sentToWorker.find(msg => msg.type === 'claude_quota_state' && msg.requestId === (sig2.signal as any).requestId);
      expect(reply2?.rejectedScheduledTurnId).toBeUndefined();
      expect((reply2?.state as ClaudeQuotaRecovery | undefined)?.active?.claim).toMatchObject({
        turnId: turnValid, automatic: true,
      });

      h.scope.applyClaudeQuotaState(reply2!.state, reply2!.requestId, reply2!.rejectedScheduledTurnId);
      expect(h.scope.ownerChooserPermit).toMatchObject({ turnId: turnValid, used: false });
      vi.useRealTimers();
      h.scope.isPromptReady = true;
      await h.flush();
      expect(h.admissionCalls.length).toBeGreaterThanOrEqual(1);
      expect(new Set(h.admissionCalls)).toEqual(new Set([turnValid]));
      expect(h.pastes).toEqual(['valid scheduled run']);
      expect(h.keys).toContain('Enter');

      // Also verify `retain` (when task loader is absent) does NOT send `rejectedScheduledTurnId`.
      exposeTaskLoader = false;
      initWorkerPool({
        sessionReply: reply,
        getSessionWorkingDir: () => process.cwd(),
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });
      const session2 = sessionStore.createSession('oc_fixture_2', 'om_fixture_2', 'fixture', 'group', 'chat');
      session2.scheduledRuns = {
        [turnValid]: { taskId: validTaskId, runId: 'run-2', turnId: turnValid, trigger: 'scheduler', silent: true },
      };
      session2.workerGeneration = 1;
      const sent2: Array<Record<string, unknown>> = [];
      const w2 = Object.assign(new EventEmitter(), {
        killed: false, send: vi.fn((msg: Record<string, unknown>) => { sent2.push(msg); }),
        kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
      });
      const ds2 = { larkAppId: app, chatId: 'oc_fixture_2', scope: 'chat', workerPort: 9999, worker: w2, workerGeneration: 1, session: session2 } as unknown as DaemonSession;
      __testOnly_setupWorkerHandlers(ds2, w2 as any, undefined, 1);
      for (const l of w2.listeners('message')) {
        await l({
          type: 'claude_quota',
          signal: {
            kind: 'refused',
            refusal: {
              id: 'ep-retain', nativeId: 'native', at: Date.now(),
              limit: { limited: true, kind: 'usage', retryAtMs: Date.now() - 100, retryLabel: 'now', retryReady: true },
            },
          },
          turnId: turnValid,
        });
      }
      sent2.length = 0;
      for (const l of w2.listeners('message')) {
        await l({
          type: 'claude_quota',
          signal: { kind: 'menu', episodeId: 'ep-retain', requestId: 'req-retain', inputTurnId: turnValid, automatic: true, canEscape: true, runtime: 'w:1' },
          turnId: turnValid,
        });
      }
      const retainReply = sent2.find(m => m.type === 'claude_quota_state' && m.requestId === 'req-retain');
      expect(retainReply).toBeDefined();
      expect(retainReply?.rejectedScheduledTurnId).toBeUndefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});

describe('Joint regression: quota × recall × Router absorbed reply × disabled/valid schedules', () => {
  it('handles recalled Router follow-up, paste-vetoed human recovery, and disabled schedule head before running the valid schedule', async () => {
    const now = Date.now();
    const disabledTaskId = 'f1b2c3d4';
    const validTaskId = 'f2b2c3d4';
    const turnDisabled = `schedule:${disabledTaskId}:33333333-1234-1234-1234-123456789abc`;
    const turnValid = `schedule:${validTaskId}:44444444-1234-1234-1234-123456789abc`;

    // 1. Daemon routes a Router proposal absorbed by a silent host.
    const ds = {
      larkAppId: 'cli_fixture', chatId: 'oc_review', scope: 'thread', chatType: 'group',
      session: {
        sessionId: 'sid_joint', larkAppId: 'cli_fixture', chatId: 'oc_review', rootMessageId: 'om_root', scope: 'thread',
        turnReplyContexts: {
          trg_router_joint: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: 'om_router_joint' },
        },
      },
    } as unknown as DaemonSession;
    recordTriggerFailureSuppression(ds, 'trg_silent_host');
    const routerRoute = workerReplyRouteFor(ds, 'trg_router_joint');
    expect(routerRoute).toEqual({ replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_router_joint' });

    // 2. Worker enters a quota episode with recalled human, recalled Router follow-up,
    //    a human whose paste gets recalled mid-flight, a disabled schedule, and a valid schedule.
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-joint', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now - 500, retryLabel: 'now', retryReady: true },
    };
    const recalledHuman = { turnId: 'om_recalled_h', content: 'recalled before flush', trustedCaller: { senderType: 'user' } };
    const routerFollowUp = {
      turnId: 'trg_router_joint',
      content: absorbedReplyFollowUpPrompt('om_router_joint'),
      noReplay: true,
      absorbedReplyFollowUp: true,
    };
    const vetoedHuman = { turnId: 'om_vetoed_h', content: 'vetoed during paste', trustedCaller: { senderType: 'user' } };
    const disabledSched = { turnId: turnDisabled, content: 'disabled sched', scheduledRun: { taskId: disabledTaskId, runId: 'r1', turnId: turnDisabled, trigger: 'scheduler' } };
    const validSched = { turnId: turnValid, content: 'valid sched', scheduledRun: { taskId: validTaskId, runId: 'r2', turnId: turnValid, trigger: 'scheduler' } };

    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [recalledHuman, routerFollowUp, vetoedHuman, disabledSched, validSched],
    });
    h.scope.rememberTurnReplyRoute({ turnId: 'trg_router_joint', ...routerRoute });
    h.scope.absorbedReplyFollowUpPending.add(h.scope.turnReplyRouteKey('trg_router_joint'));
    h.store.stage({ chatId: 'oc_review', messageId: 'om_recalled_h', sessionId: h.scope.sessionId, turnId: 'om_recalled_h' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_router_joint', sessionId: h.scope.sessionId, turnId: 'trg_router_joint' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_vetoed_h', sessionId: h.scope.sessionId, turnId: 'om_vetoed_h' });
    h.store.recall('oc_review', 'om_recalled_h');
    h.store.recall('oc_review', 'om_router_joint');

    // Step A: Recovery selection skips both recalled items and selects vetoedHuman (strict FIFO, automatic reset try).
    expect(h.scope.claudeQuotaRecoveryInput(episode, now)).toEqual({ input: vetoedHuman, automatic: true });

    // Step B: Flush during quota hold immediately cancels both recalled items without touching CLI.
    await h.flush();
    expect(h.terminals).toContainEqual(['om_recalled_h', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.terminals).toContainEqual(['trg_router_joint', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_vetoed_h', turnDisabled, turnValid]);
    expect(h.pastes).toEqual([]);

    // Step C: vetoedHuman gets a real human recovery claim via daemon, then is recalled mid-paste -> claim is cleanly released.
    h.scope.claudeOwnerChooserHoldsInput('Screen');
    const humanMenuReq = h.quotaSignals.filter(s => s.kind === 'menu').at(-1) as Extract<ClaudeQuotaSignal, { kind: 'menu' }>;
    expect(humanMenuReq.inputTurnId).toBe('om_vetoed_h');
    expect(h.getDaemonState()?.active?.claim?.id).toBe(humanMenuReq.requestId);
    h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()), humanMenuReq.requestId);
    expect(h.scope.ownerChooserPermit).toMatchObject({ id: humanMenuReq.requestId, turnId: 'om_vetoed_h', used: false });
    h.scope.backend.sendBracketedPaste = (text: string) => {
      h.pastes.push(text);
      h.setLastPasted(text);
      h.setComposerEmpty(false);
      if (text === 'vetoed during paste') h.store.recall('oc_review', 'om_vetoed_h');
      return true;
    };
    h.scope.isPromptReady = true;
    await h.flush();

    expect(h.keys).toEqual([]);
    expect(h.terminals).toContainEqual(['om_vetoed_h', 'cancelled', 'lark_message_recalled', undefined]);
    expect(h.getDaemonState()?.active?.claim).toBeUndefined();
    expect(h.getDaemonState()?.active?.automaticAttempted).toBeUndefined();

    // Step D: Parked draft clears -> disabled schedule is rejected & dropped -> valid schedule gets the automatic claim and writes.
    h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()));
    h.scope.claudeForegroundParkedDraft = undefined;
    h.setComposerEmpty(true);
    expect(h.scope.claudeQuotaRecoveryInput(h.getDaemonState()!.active!, Date.now())).toEqual({ input: disabledSched, automatic: true });

    // Simulate daemon rejecting disabledSched with rejectedScheduledTurnId.
    const defaultSendQuota = h.scope.sendClaudeQuota;
    h.scope.sendClaudeQuota = (signal: ClaudeQuotaSignal) => {
      if (signal.kind === 'menu' && signal.inputTurnId === turnDisabled) {
        h.quotaSignals.push(signal);
        return;
      }
      defaultSendQuota(signal);
    };
    h.scope.claudeOwnerChooserHoldsInput('Screen');
    const menuReq1 = h.quotaSignals.filter(s => s.kind === 'menu').at(-1) as Extract<ClaudeQuotaSignal, { kind: 'menu' }>;
    expect(menuReq1.inputTurnId).toBe(turnDisabled);
    h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()), menuReq1.requestId, turnDisabled);
    expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual([turnValid]);

    // Worker requests for validSched -> daemon grants -> validSched writes!
    h.scope.claudeOwnerChooserHoldsInput('Screen');
    const menuReq2 = h.quotaSignals.filter(s => s.kind === 'menu').at(-1) as Extract<ClaudeQuotaSignal, { kind: 'menu' }>;
    expect(menuReq2.inputTurnId).toBe(turnValid);
    expect(h.getDaemonState()?.active?.claim).toMatchObject({ turnId: turnValid, automatic: true });
    h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()), menuReq2.requestId);
    h.scope.isPromptReady = true;
    await h.flush();

    expect(h.admissionCalls.length).toBeGreaterThanOrEqual(1);
    expect(new Set(h.admissionCalls)).toEqual(new Set([turnValid]));
    expect(h.pastes).toContain('valid sched');
    expect(h.keys).toContain('Enter');
  });
});

describe('F1A/F1B/F3 production scope and rate_limit_menu regression tests', () => {
  function attachRealSessionScope(
    h: ReturnType<typeof createQuotaRecallWorkerHarness>,
    opts: { appId?: string; sessionId?: string; executions: Array<{ turnId: string; dispatchAttempt?: number }> },
  ) {
    const appId = opts.appId ?? 'cli_f1_test';
    const sessionId = opts.sessionId ?? h.scope.sessionId;
    const contractDir = scratch('bmx-f1-contract-');
    const contractStore = new SessionContractStore(contractDir, appId);
    const ds = {
      larkAppId: appId,
      chatId: 'oc_review',
      cliReadyGeneration: 0,
      session: { sessionId, status: 'active', cliId: 'claude-code' },
      initConfig: { cliId: 'claude-code', backendType: 'tmux' },
    } as unknown as DaemonSession;
    const controller = new SessionController(ds, contractStore);
    const bootstrap = controller.bindWorker(1);
    const workerRef = bootstrap.worker;
    const eventScope = new WorkerSessionEventScope(bootstrap.session, workerRef);
    const binding = eventScope.beginRuntime(undefined, 'phys-claude-1');
    const runtime = controller.reserveBinding(binding.bindingId, workerRef);
    controller.bindRuntime(binding.bindingId, workerRef, {
      backend: 'tmux',
      physicalId: 'phys-claude-1',
      nativeSessionId: 'native-claude-1',
      proof: 'process_start',
    });
    eventScope.assign(binding.bindingId, runtime);

    const executions = opts.executions.map(({ turnId, dispatchAttempt }) => {
      const exec = controller.admitInput(turnId, dispatchAttempt);
      eventScope.noteAdmission({ ref: exec, phase: 'queued' });
      return exec;
    });

    const contractEvents: Array<Record<string, unknown>> = [];
    const contractAdmissions: Array<{ type: string; admission: ReturnType<SessionController['ingest']> }> = [];
    const origSend = h.scope.send;
    h.scope.workerSessionEventScope = eventScope;
    h.scope.turnExecutionClock = new TurnExecutionClock();
    h.scope.pendingTurnExecutionStart = undefined;
    h.scope.send = (msg: Record<string, unknown>, origin?: CapturedSessionOrigin) => {
      origSend(msg);
      if ((msg.type === 'turn_execution_started' || msg.type === 'turn_execution_unwritten') && typeof msg.turnId === 'string') {
        const resolvedOrigin = origin ?? eventScope.origin(msg.turnId, msg.dispatchAttempt as number | undefined);
        const envelope = eventScope.envelope(resolvedOrigin);
        const scopedMsg = { ...msg, sessionContract: envelope };
        contractEvents.push(scopedMsg);
        const admission = controller.ingest(scopedMsg, workerRef);
        contractAdmissions.push({ type: msg.type, admission });
      }
    };
    h.scope.markTurnExecutionStart = loadWorkerFunction('markTurnExecutionStart', h.scope);
    h.scope.queueAbsorbedReplyFollowUp = loadWorkerFunction('queueAbsorbedReplyFollowUp', h.scope);
    return { contractStore, controller, eventScope, workerRef, binding, runtime, executions, contractEvents, contractAdmissions };
  }

  it('F1A: allows Claude absorbed follow-ups (native om_ and Router trg_) under real WorkerSessionEventScope without regressing execution_phase', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-f1a', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now - 1_000, retryLabel: 'now', retryReady: true },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_human_f1a', content: 'native question', trustedCaller: { senderType: 'user' } },
      ],
    });
    // No active quota hold; normal interactive Claude flush with real scope + transcript bridge.
    h.scope.claudeQuotaState = undefined;
    h.scope.claudeLimitEvidenceAfterMs = undefined;
    h.scope.shouldStopPendingBatch = () => false;
    h.scope.durableTurnInFlight = false;
    h.scope.bridgeJsonlPath = '/tmp/f1a-claude-bridge.jsonl';
    h.scope.bridgeBaselineDone = false;
    h.scope.bridgeQueue = { peek: () => [], holdForWrite: () => {}, releaseWriteHold: () => {} };
    h.scope.bridgeMarkPendingTurn = (_content: string, turnId?: string) => turnId ?? 'bridge-turn';
    h.scope.currentClaudePtyStartEvidence = () => undefined;
    h.scope.rememberTurnReplyRoute({
      turnId: 'om_human_f1a', replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_human_f1a',
    });
    h.scope.rememberTurnReplyRoute({
      turnId: 'trg_router_f1a', dispatchAttempt: 1, replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_router_src_1',
    });

    const wired = attachRealSessionScope(h, {
      executions: [
        { turnId: 'om_human_f1a' },
        { turnId: 'trg_router_f1a', dispatchAttempt: 1 },
      ],
    });
    try {
      // 1. Initial writes record submissions and emit turn_execution_started once each
      //    (enqueue one at a time so serialClaude finishes each flush cleanly).
      await h.flush();
      h.scope.pendingMessages.push({
        turnId: 'trg_router_f1a', dispatchAttempt: 1, content: 'router proposal question', trustedCaller: { senderType: 'user' },
      });
      h.scope.isPromptReady = true;
      await h.flush();
      expect(h.pastes).toEqual(['native question', 'router proposal question']);
      expect(h.sent.filter(m => m.type === 'turn_execution_started')).toHaveLength(2);
      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);

      // Advance both executions to 'accepted' on daemon and local scope (simulating native_input_consumed).
      for (const exec of wired.executions) {
        const origin = wired.eventScope.origin(exec.turnId, exec.dispatchAttempt);
        const consumed = {
          type: 'native_input_consumed',
          turnId: exec.turnId,
          ...(exec.dispatchAttempt !== undefined ? { dispatchAttempt: exec.dispatchAttempt } : {}),
          sessionContract: wired.eventScope.envelope(origin),
        };
        expect(wired.controller.ingest(consumed, wired.workerRef).kind).toBe('current');
        wired.eventScope.noteAdmission({ ref: exec, runtime: wired.runtime, phase: 'accepted' });
      }
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId)?.phase).toBe('accepted');
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[1]!.executionId)?.phase).toBe('accepted');

      // 2. Host turn finishes without answering either absorbed member -> queue follow-ups one by one.
      h.scope.flushPending = async () => {};
      h.scope.queueAbsorbedReplyFollowUp({ turnId: 'om_human_f1a' });
      h.scope.durableTurnInFlight = false;
      h.scope.isPromptReady = true;
      await h.flush();

      h.scope.queueAbsorbedReplyFollowUp({ turnId: 'trg_router_f1a', dispatchAttempt: 1 });
      h.scope.durableTurnInFlight = false;
      h.scope.isPromptReady = true;
      await h.flush();

      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(h.pastes).toHaveLength(4);
      expect(h.pastes[2]).toContain('om_human_f1a');
      expect(h.pastes[3]).toContain('om_router_src_1');
      // Must NOT emit duplicate turn_execution_started or regress execution_phase from 'accepted' -> 'submitting'.
      expect(h.sent.filter(m => m.type === 'turn_execution_started')).toHaveLength(2);
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId)?.phase).toBe('accepted');
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[1]!.executionId)?.phase).toBe('accepted');

      // 4. Verify scope boundaries on canSubmitAbsorbedFollowUp:
      //    - authorizationPending blocks
      wired.binding.authorizationPending = true;
      expect(wired.eventScope.canSubmitAbsorbedFollowUp('om_human_f1a')).toBe(false);
      wired.binding.authorizationPending = false;
      expect(wired.eventScope.canSubmitAbsorbedFollowUp('om_human_f1a')).toBe(true);
      //    - reconciling execution blocks
      wired.eventScope.noteAdmission({ ref: wired.executions[0]!, runtime: wired.runtime, phase: 'reconciling' });
      expect(wired.eventScope.canSubmitAbsorbedFollowUp('om_human_f1a')).toBe(false);
      //    - settled execution blocks
      wired.eventScope.noteAdmission({ ref: wired.executions[0]!, runtime: wired.runtime, phase: 'succeeded' });
      expect(wired.eventScope.canSubmitAbsorbedFollowUp('om_human_f1a')).toBe(false);
      //    - different physical process blocks
      wired.eventScope.beginRuntime(undefined, 'phys-claude-2');
      expect(wired.eventScope.canSubmitAbsorbedFollowUp('trg_router_f1a', 1)).toBe(false);
      //    - ordinary duplicate (not absorbed follow-up) remains rejected by canSubmit
      expect(wired.eventScope.canSubmit('trg_router_f1a', 1)).toBe(false);
    } finally {
      wired.contractStore.close();
    }
  });

  it('F1B: rolls back unwritten WorkerSessionEventScope submission on heldByClaudeDialog untouched so retry delivers cleanly', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-f1b-dialog', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
      claim: { id: 'claim-f1b', at: now - 100, turnId: 'om_human_b1', runtime: 'worker-test:1', changedLogin: 'acct-b' },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_human_b1', content: 'dialog held human message', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.ownerChooserPermit = { id: 'claim-f1b', turnId: 'om_human_b1', generation: h.scope.cliSpawnGeneration, used: false };
    const wired = attachRealSessionScope(h, { executions: [{ turnId: 'om_human_b1' }] });
    try {
      // Trigger heldByClaudeDialog after guardClaudeTerminal beforeSubmit has run prepareNormalWrite():
      // the adapter invokes beforeSubmit, then submitGuard.current() sees rate_limit_menu -> untouched.
      const rateLimitMenu = [
        'You have hit your limit · resets 5pm',
        'What do you want to do?',
        '❯ 1. Stop and wait for limit to reset',
        '  2. Wait here',
      ].join('\n');
      let dialogAppeared = false;
      const realWriteInput = h.scope.cliAdapter.writeInput.bind(h.scope.cliAdapter);
      h.scope.cliAdapter = {
        ...h.scope.cliAdapter,
        writeInput: async (handle: unknown, text: string, opts: any) => {
          if (!dialogAppeared) {
            dialogAppeared = true;
            opts?.beforeSubmit?.();
            h.setScreenRaw(rateLimitMenu);
            expect(opts?.submitGuard?.current()).toBe(false);
            return { submitted: false, submissionDisposition: 'untouched' };
          }
          return realWriteInput(handle, text, opts);
        },
      };

      await h.flush();

      expect(h.quotaSignals).toContainEqual(expect.objectContaining({ kind: 'attempted' }));
      expect(h.quotaSignals).toContainEqual(expect.objectContaining({ kind: 'released', requeued: true }));
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_human_b1']);
      expect(h.pastes).toEqual([]);
      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);

      // Clear dialog, grant next permit, and retry flush -> must deliver with zero turn_input_rejected!
      h.setScreenRaw('────────────────────\n❯ \n────────────────────\n');
      h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()));
      const nextClaim = advanceClaudeQuota(h.getDaemonState(), {
        kind: 'menu', episodeId: 'ep-f1b-dialog', requestId: 'claim-f1b-2', inputTurnId: 'om_human_b1',
        runtime: 'worker-test:1', login: 'acct-b', canEscape: true,
      }, Date.now());
      h.setDaemonState(nextClaim);
      h.scope.claudeQuotaState = structuredClone(nextClaim);
      h.scope.ownerChooserPermit = { id: 'claim-f1b-2', turnId: 'om_human_b1', generation: h.scope.cliSpawnGeneration, used: false };
      h.scope.isPromptReady = true;

      await h.flush();

      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(h.pastes).toEqual(['dialog held human message']);
      expect(h.keys).toContain('Enter');
      expect(h.scope.pendingMessages).toEqual([]);
    } finally {
      wired.contractStore.close();
    }
  });

  it('F1B: rolls back unwritten WorkerSessionEventScope submission on recallVetoedOnlyContext so requeued input delivers cleanly', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-f1b-ctx', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now - 1_000, retryLabel: 'now', retryReady: true },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_human_ctx', content: 'keep this user message', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.claudeQuotaState = undefined;
    h.scope.claudeLimitEvidenceAfterMs = undefined;
    h.store.stage({ chatId: 'oc_review', messageId: 'om_human_ctx', sessionId: h.scope.sessionId, turnId: 'om_human_ctx' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_bg_ctx', sessionId: h.scope.sessionId, turnId: 'om_human_ctx', context: true });
    const wired = attachRealSessionScope(h, { executions: [{ turnId: 'om_human_ctx' }] });
    try {
      let recalledContextOnce = false;
      const origPaste = h.scope.backend.sendBracketedPaste;
      h.scope.backend.sendBracketedPaste = (text: string) => {
        const ok = origPaste(text);
        if (!recalledContextOnce) {
          recalledContextOnce = true;
          // Recall ONLY a context message after prepareNormalWrite (before Enter) -> recallVetoedOnlyContext.
          h.store.recall('oc_review', 'om_bg_ctx');
        }
        return ok;
      };

      await h.flush();

      // First attempt was vetoed before Enter and requeued; parked draft holds until cleared.
      expect(h.keys).toEqual([]);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_human_ctx']);
      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);

      // Clear parked draft (as recoverClaudeRecallDrafts does) and retry -> must deliver cleanly without execution_reconciliation_required!
      for (const attempt of h.store.attempts(h.scope.sessionId)) {
        h.store.resolveAttempt(h.scope.sessionId, attempt.id, 'untouched');
      }
      h.scope.claudeForegroundParkedDraft = undefined;
      h.setComposerEmpty(true);
      h.scope.isPromptReady = true;

      await h.flush();

      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(h.keys).toContain('Enter');
      expect(h.scope.pendingMessages).toEqual([]);

      // Safety check: rollbackUnwrittenSubmission refuses once execution reaches 'accepted'.
      wired.eventScope.noteAdmission({ ref: wired.executions[0]!, runtime: wired.runtime, phase: 'accepted' });
      expect(wired.eventScope.rollbackUnwrittenSubmission('om_human_ctx')).toBe(false);
      expect(wired.eventScope.canSubmit('om_human_ctx')).toBe(false);
    } finally {
      wired.contractStore.close();
    }
  });

  it('F3: settles recalled pending heads (absorbed follow-up and single inputs) immediately while rate_limit_menu is visible without touching the menu', async () => {
    const now = Date.now();
    const rateLimitMenu = [
      'You have hit your limit · resets 5pm',
      'What do you want to do?',
      '❯ 1. Stop and wait for limit to reset',
      '  2. Wait here',
    ].join('\n');
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-f3', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: '5pm', retryReady: false },
    };

    // Case 1: Queue has ONLY a recalled absorbed follow-up behind rate_limit_menu.
    const hOnlyFu = createQuotaRecallWorkerHarness({
      episode,
      screenRaw: rateLimitMenu,
      pendingMessages: [
        {
          turnId: 'om_recalled_fu_menu',
          content: absorbedReplyFollowUpPrompt('om_recalled_fu_menu'),
          noReplay: true,
          absorbedReplyFollowUp: true,
        },
      ],
    });
    hOnlyFu.store.stage({ chatId: 'oc_review', messageId: 'om_recalled_fu_menu', sessionId: hOnlyFu.scope.sessionId, turnId: 'om_recalled_fu_menu' });
    hOnlyFu.scope.absorbedReplyFollowUpPending.add(hOnlyFu.scope.turnReplyRouteKey('om_recalled_fu_menu'));
    hOnlyFu.store.recall('oc_review', 'om_recalled_fu_menu');

    await hOnlyFu.flush();

    expect(hOnlyFu.scope.pendingMessages).toEqual([]);
    expect(hOnlyFu.terminals).toContainEqual(['om_recalled_fu_menu', 'cancelled', 'lark_message_recalled', undefined]);
    expect(hOnlyFu.pastes).toEqual([]);
    expect(hOnlyFu.keys).toEqual([]);
    expect(hOnlyFu.escActions).toEqual([]);

    // Case 2: Mixed recalled heads (absorbed follow-up + single human + durable single) ahead of a valid human input under rate_limit_menu.
    const validHuman = { turnId: 'om_valid_after_menu', content: 'valid human behind menu', trustedCaller: { senderType: 'user' } };
    const hMixed = createQuotaRecallWorkerHarness({
      episode,
      screenRaw: rateLimitMenu,
      pendingMessages: [
        {
          turnId: 'om_recalled_fu_2',
          content: absorbedReplyFollowUpPrompt('om_recalled_fu_2'),
          noReplay: true,
          absorbedReplyFollowUp: true,
        },
        { turnId: 'om_recalled_single_menu', content: 'recalled single', trustedCaller: { senderType: 'user' } },
        { turnId: 'om_recalled_durable_menu', dispatchAttempt: 1, content: 'recalled durable' },
        validHuman,
      ],
    });
    hMixed.store.stage({ chatId: 'oc_review', messageId: 'om_recalled_fu_2', sessionId: hMixed.scope.sessionId, turnId: 'om_recalled_fu_2' });
    hMixed.store.stage({ chatId: 'oc_review', messageId: 'om_recalled_single_menu', sessionId: hMixed.scope.sessionId, turnId: 'om_recalled_single_menu' });
    hMixed.store.stage({ chatId: 'oc_review', messageId: 'om_recalled_durable_menu', sessionId: hMixed.scope.sessionId, turnId: 'om_recalled_durable_menu' });
    hMixed.store.stage({ chatId: 'oc_review', messageId: 'om_valid_after_menu', sessionId: hMixed.scope.sessionId, turnId: 'om_valid_after_menu' });
    hMixed.scope.absorbedReplyFollowUpPending.add(hMixed.scope.turnReplyRouteKey('om_recalled_fu_2'));
    hMixed.store.recall('oc_review', 'om_recalled_fu_2');
    hMixed.store.recall('oc_review', 'om_recalled_single_menu');
    hMixed.store.recall('oc_review', 'om_recalled_durable_menu');

    await hMixed.flush();

    expect(hMixed.terminals).toContainEqual(['om_recalled_fu_2', 'cancelled', 'lark_message_recalled', undefined]);
    expect(hMixed.terminals).toContainEqual(['om_recalled_single_menu', 'cancelled', 'lark_message_recalled', undefined]);
    expect(hMixed.terminals).toContainEqual(['om_recalled_durable_menu', 'cancelled', 'lark_message_recalled', 1]);
    expect(hMixed.scope.pendingMessages).toEqual([validHuman]);
    expect(hMixed.pastes).toEqual([]);
    expect(hMixed.keys).toEqual([]);
    expect(hMixed.escActions).toEqual([]);
  });

  it('R1-跨重启: synchronizes unwritten rollback with SessionController across CLI restart to runtime2 and rejects unbind after accepted', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-r1-restart', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
      claim: { id: 'claim-r1-1', at: now - 100, turnId: 'om_r1_restart', runtime: 'worker-test:1', changedLogin: 'acct-b' },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_r1_restart', content: 'restart after dialog hold', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.ownerChooserPermit = { id: 'claim-r1-1', turnId: 'om_r1_restart', generation: h.scope.cliSpawnGeneration, used: false };
    const wired = attachRealSessionScope(h, { executions: [{ turnId: 'om_r1_restart' }] });
    try {
      const rateLimitMenu = [
        'You have hit your limit · resets 5pm',
        'What do you want to do?',
        '❯ 1. Stop and wait for limit to reset',
        '  2. Wait here',
      ].join('\n');
      let dialogAppeared = false;
      const realWriteInput = h.scope.cliAdapter.writeInput.bind(h.scope.cliAdapter);
      h.scope.cliAdapter = {
        ...h.scope.cliAdapter,
        writeInput: async (handle: unknown, text: string, opts: any) => {
          if (!dialogAppeared) {
            dialogAppeared = true;
            opts?.beforeSubmit?.();
            h.setScreenRaw(rateLimitMenu);
            expect(opts?.submitGuard?.current()).toBe(false);
            return { submitted: false, submissionDisposition: 'untouched' };
          }
          return realWriteInput(handle, text, opts);
        },
      };

      await h.flush();

      // First attempt was unwritten and rolled back both locally and on daemon.
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_r1_restart']);
      const afterRollback = wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId);
      expect(afterRollback?.phase).toBe('queued');
      expect(afterRollback?.runtime).toBeUndefined();

      // Simulate CLI exit on runtime1 (account-switch restart) -> fresh physical process runtime2.
      const exitMsg = {
        type: 'claude_exit',
        sessionContract: wired.eventScope.envelope({ bindingId: wired.binding.bindingId, runtime: wired.runtime }),
      };
      expect(wired.controller.ingest(exitMsg, wired.workerRef).kind).toBe('current');

      const binding2 = wired.eventScope.beginRuntime(undefined, 'phys-claude-2');
      const runtime2 = wired.controller.reserveBinding(binding2.bindingId, wired.workerRef);
      wired.controller.bindRuntime(binding2.bindingId, wired.workerRef, {
        backend: 'tmux',
        physicalId: 'phys-claude-2',
        nativeSessionId: 'native-claude-2',
        proof: 'process_start',
      });
      wired.eventScope.assign(binding2.bindingId, runtime2);

      // Clear dialog and retry flush on runtime2 -> must be accepted end-to-end with 0 execution_scope_unproven.
      h.scope.cliSpawnGeneration += 1;
      h.setScreenRaw('────────────────────\n❯ \n────────────────────\n');
      h.scope.claudeQuotaState = undefined;
      h.scope.claudeLimitEvidenceAfterMs = undefined;
      h.scope.ownerChooserPermit = undefined;
      h.scope.isPromptReady = true;

      await h.flush();

      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(h.pastes).toEqual(['restart after dialog hold']);
      expect(h.keys).toContain('Enter');
      const starts = wired.contractAdmissions.filter(entry => entry.type === 'turn_execution_started');
      expect(starts).toHaveLength(2);
      expect(starts[1]!.admission.kind).toBe('current');

      // Advance to accepted on runtime2; unwritten rollback MUST be refused locally and on daemon.
      const origin2 = wired.eventScope.origin('om_r1_restart');
      expect(origin2?.runtime).toEqual(runtime2);
      const consumed2 = {
        type: 'native_input_consumed',
        turnId: 'om_r1_restart',
        sessionContract: wired.eventScope.envelope(origin2),
      };
      expect(wired.controller.ingest(consumed2, wired.workerRef).kind).toBe('current');
      wired.eventScope.noteAdmission({ ref: wired.executions[0]!, runtime: runtime2, phase: 'accepted' });

      expect(wired.eventScope.rollbackUnwrittenSubmission('om_r1_restart')).toBe(false);
      const forgedUnwritten = {
        type: 'turn_execution_unwritten',
        turnId: 'om_r1_restart',
        reason: 'forged_after_accepted',
        sessionContract: wired.eventScope.envelope(origin2),
      };
      expect(wired.controller.ingest(forgedUnwritten, wired.workerRef).kind).toBe('reject');
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId)?.phase).toBe('accepted');
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId)?.runtime).toEqual(runtime2);

      // final_output and turn_terminal on runtime2 must both be admitted (0 execution_scope_unproven).
      const final2 = {
        type: 'final_output',
        turnId: 'om_r1_restart',
        content: 'answered on runtime2',
        sessionContract: wired.eventScope.envelope(origin2),
      };
      const terminal2 = {
        type: 'turn_terminal',
        turnId: 'om_r1_restart',
        status: 'completed',
        sessionContract: wired.eventScope.envelope(origin2),
      };
      expect(wired.controller.ingest(final2, wired.workerRef).kind).toBe('current');
      expect(wired.controller.ingest(terminal2, wired.workerRef).kind).toBe('current');
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId)?.phase).toBe('succeeded');
    } finally {
      wired.contractStore.close();
    }
  });

  it('R1-同进程 rebind: synchronizes unwritten rollback with SessionController across same-process semantic rebind', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-r1-rebind', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now - 1_000, retryLabel: 'now', retryReady: true },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_r1_rebind', content: 'rebind after unwritten recall veto', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.claudeQuotaState = undefined;
    h.scope.claudeLimitEvidenceAfterMs = undefined;
    h.store.stage({ chatId: 'oc_review', messageId: 'om_r1_rebind', sessionId: h.scope.sessionId, turnId: 'om_r1_rebind' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_bg_r1_rebind', sessionId: h.scope.sessionId, turnId: 'om_r1_rebind', context: true });
    const wired = attachRealSessionScope(h, { executions: [{ turnId: 'om_r1_rebind' }] });
    try {
      let recalledOnce = false;
      const origPaste = h.scope.backend.sendBracketedPaste;
      h.scope.backend.sendBracketedPaste = (text: string) => {
        const ok = origPaste(text);
        if (!recalledOnce) {
          recalledOnce = true;
          h.store.recall('oc_review', 'om_bg_r1_rebind');
        }
        return ok;
      };

      await h.flush();

      expect(h.keys).toEqual([]);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_r1_rebind']);

      // In-process semantic rebind (same physicalId, new nativeSessionId -> runtime2).
      const binding2 = wired.eventScope.beginRuntime(undefined, wired.binding.physicalId);
      const runtime2 = wired.controller.reserveBinding(binding2.bindingId, wired.workerRef);
      wired.controller.bindRuntime(binding2.bindingId, wired.workerRef, {
        backend: 'tmux',
        physicalId: wired.binding.physicalId,
        nativeSessionId: 'native-claude-rebind',
        proof: 'process_start',
      });
      wired.eventScope.assign(binding2.bindingId, runtime2);

      for (const attempt of h.store.attempts(h.scope.sessionId)) {
        h.store.resolveAttempt(h.scope.sessionId, attempt.id, 'untouched');
      }
      h.scope.claudeForegroundParkedDraft = undefined;
      h.setComposerEmpty(true);
      h.scope.isPromptReady = true;

      await h.flush();

      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(h.keys).toContain('Enter');
      const starts = wired.contractAdmissions.filter(entry => entry.type === 'turn_execution_started');
      expect(starts).toHaveLength(2);
      expect(starts[1]!.admission.kind).toBe('current');

      const origin2 = wired.eventScope.origin('om_r1_rebind');
      expect(origin2?.runtime).toEqual(runtime2);
      const final2 = {
        type: 'final_output',
        turnId: 'om_r1_rebind',
        content: 'answered after rebind',
        sessionContract: wired.eventScope.envelope(origin2),
      };
      const terminal2 = {
        type: 'turn_terminal',
        turnId: 'om_r1_rebind',
        status: 'completed',
        sessionContract: wired.eventScope.envelope(origin2),
      };
      expect(wired.controller.ingest(final2, wired.workerRef).kind).toBe('current');
      expect(wired.controller.ingest(terminal2, wired.workerRef).kind).toBe('current');
      expect(wired.contractStore.execution(wired.controller.ref, wired.executions[0]!.executionId)?.phase).toBe('succeeded');
    } finally {
      wired.contractStore.close();
    }
  });

  it('R2-durable recallVetoedOnlyContext: resets durableTurnInFlight under real pendingInputMayFlush so retry and subsequent human turn flush', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-r2-ctx', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now - 1_000, retryLabel: 'now', retryReady: true },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_dur_ctx', dispatchAttempt: 1, content: 'durable ctx msg', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.claudeQuotaState = undefined;
    h.scope.claudeLimitEvidenceAfterMs = undefined;
    h.scope.durableTurnInFlight = false;
    h.scope.pendingInputMayFlush = pendingInputMayFlush;
    h.scope.bridgeJsonlPath = '/tmp/r2-ctx-claude-bridge.jsonl';
    h.scope.bridgeBaselineDone = true;
    h.scope.bridgeQueue = new BridgeTurnQueue();
    h.scope.bridgeMarkPendingTurn = (messageText: string, preferredTurnId?: string, dispatchAttempt?: number) =>
      h.scope.bridgeQueue.mark(preferredTurnId ?? 'bridge-r2-ctx', makeFingerprint(messageText), Date.now(), messageText, dispatchAttempt);
    h.scope.currentClaudePtyStartEvidence = () => undefined;
    h.store.stage({ chatId: 'oc_review', messageId: 'om_dur_ctx', sessionId: h.scope.sessionId, turnId: 'om_dur_ctx' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_bg_dur_ctx', sessionId: h.scope.sessionId, turnId: 'om_dur_ctx', context: true });
    const wired = attachRealSessionScope(h, { executions: [{ turnId: 'om_dur_ctx', dispatchAttempt: 1 }] });
    try {
      let recalledOnce = false;
      const origPaste = h.scope.backend.sendBracketedPaste;
      h.scope.backend.sendBracketedPaste = (text: string) => {
        const ok = origPaste(text);
        if (!recalledOnce) {
          recalledOnce = true;
          h.store.recall('oc_review', 'om_bg_dur_ctx');
        }
        return ok;
      };

      await h.flush();

      // Durable turn was never submitted -> durableTurnInFlight MUST be reset to false!
      expect(h.pastes).toEqual(['durable ctx msg']);
      expect(h.keys).toEqual([]);
      expect(h.scope.durableTurnInFlight).toBe(false);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_dur_ctx']);

      // Clear parked draft, append a subsequent ordinary human turn, and retry flush.
      for (const attempt of h.store.attempts(h.scope.sessionId)) {
        h.store.resolveAttempt(h.scope.sessionId, attempt.id, 'untouched');
      }
      h.scope.claudeForegroundParkedDraft = undefined;
      h.setComposerEmpty(true);
      h.scope.pendingMessages.push({ turnId: 'om_next_human', content: 'next human msg', trustedCaller: { senderType: 'user' } });
      h.scope.isPromptReady = true;

      await h.flush();

      // Durable turn succeeded on retry; now settle it and verify the subsequent human turn is not blocked.
      expect(h.keys).toContain('Enter');
      expect(h.scope.durableTurnInFlight).toBe(true);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_next_human']);

      h.scope.durableTurnInFlight = false;
      h.scope.isPromptReady = true;
      await h.flush();

      expect(h.scope.pendingMessages).toEqual([]);
      expect(h.pastes).toContain('next human msg');
      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
    } finally {
      wired.contractStore.close();
    }
  });

  it('R2-durable heldByClaudeDialog: resets durableTurnInFlight under real pendingInputMayFlush so retry succeeds after dialog clears', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-r2-dlg', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now + 60_000, retryLabel: 'later', retryReady: false },
      claim: { id: 'claim-r2-1', at: now - 100, turnId: 'om_dur_dlg', runtime: 'worker-test:1', changedLogin: 'acct-b' },
    };
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_dur_dlg', dispatchAttempt: 1, content: 'durable dialog msg', trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.durableTurnInFlight = false;
    h.scope.pendingInputMayFlush = pendingInputMayFlush;
    h.scope.bridgeJsonlPath = '/tmp/r2-dlg-claude-bridge.jsonl';
    h.scope.bridgeBaselineDone = true;
    h.scope.bridgeQueue = new BridgeTurnQueue();
    h.scope.bridgeMarkPendingTurn = (messageText: string, preferredTurnId?: string, dispatchAttempt?: number) =>
      h.scope.bridgeQueue.mark(preferredTurnId ?? 'bridge-r2-dlg', makeFingerprint(messageText), Date.now(), messageText, dispatchAttempt);
    h.scope.currentClaudePtyStartEvidence = () => undefined;
    h.scope.ownerChooserPermit = { id: 'claim-r2-1', turnId: 'om_dur_dlg', generation: h.scope.cliSpawnGeneration, used: false };
    const wired = attachRealSessionScope(h, { executions: [{ turnId: 'om_dur_dlg', dispatchAttempt: 1 }] });
    try {
      const rateLimitMenu = [
        'You have hit your limit · resets 5pm',
        'What do you want to do?',
        '❯ 1. Stop and wait for limit to reset',
        '  2. Wait here',
      ].join('\n');
      let dialogAppeared = false;
      const realWriteInput = h.scope.cliAdapter.writeInput.bind(h.scope.cliAdapter);
      h.scope.cliAdapter = {
        ...h.scope.cliAdapter,
        writeInput: async (handle: unknown, text: string, opts: any) => {
          if (!dialogAppeared) {
            dialogAppeared = true;
            opts?.beforeSubmit?.();
            h.setScreenRaw(rateLimitMenu);
            expect(opts?.submitGuard?.current()).toBe(false);
            return { submitted: false, submissionDisposition: 'untouched' };
          }
          return realWriteInput(handle, text, opts);
        },
      };

      await h.flush();

      expect(h.quotaSignals).toContainEqual(expect.objectContaining({ kind: 'released', requeued: true }));
      expect(h.scope.durableTurnInFlight).toBe(false);
      expect(h.pastes).toEqual([]);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_dur_dlg']);

      // Close dialog, grant next permit, and retry flush -> must flush cleanly under real pendingInputMayFlush.
      h.setScreenRaw('────────────────────\n❯ \n────────────────────\n');
      h.scope.applyClaudeQuotaState(structuredClone(h.getDaemonState()));
      const nextClaim = advanceClaudeQuota(h.getDaemonState(), {
        kind: 'menu', episodeId: 'ep-r2-dlg', requestId: 'claim-r2-2', inputTurnId: 'om_dur_dlg',
        runtime: 'worker-test:1', login: 'acct-b', canEscape: true,
      }, Date.now());
      h.setDaemonState(nextClaim);
      h.scope.claudeQuotaState = structuredClone(nextClaim);
      h.scope.ownerChooserPermit = { id: 'claim-r2-2', turnId: 'om_dur_dlg', generation: h.scope.cliSpawnGeneration, used: false };
      h.scope.isPromptReady = true;

      await h.flush();

      expect(h.sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(h.pastes).toEqual(['durable dialog msg']);
      expect(h.keys).toContain('Enter');
      expect(h.scope.pendingMessages).toEqual([]);
    } finally {
      wired.contractStore.close();
    }
  });

  it('R3-真实 BridgeTurnQueue: drops unstarted BridgeTurnQueue mark on recallVetoedOnlyContext rollback so om_turn_2 drains cleanly without local-* misattribution', async () => {
    const now = Date.now();
    const episode: ClaudeQuotaEpisode = {
      id: 'ep-r3-bridge', nativeId: 'native-1', at: now - 10_000, login: 'acct-a',
      limit: { limited: true, kind: 'usage', retryAtMs: now - 1_000, retryLabel: 'now', retryReady: true },
    };
    const initialContent = '[群聊上下文 msg=om_bg_r3: 背景消息]\n真实用户问题 om_ctx_r3';
    const redactedContent = '真实用户问题 om_ctx_r3';
    const h = createQuotaRecallWorkerHarness({
      episode,
      pendingMessages: [
        { turnId: 'om_ctx_r3', content: initialContent, trustedCaller: { senderType: 'user' } },
      ],
    });
    h.scope.claudeQuotaState = undefined;
    h.scope.claudeLimitEvidenceAfterMs = undefined;
    h.scope.durableTurnInFlight = false;
    h.scope.pendingInputMayFlush = pendingInputMayFlush;

    // Mount real BridgeTurnQueue + real fingerprint marking + context redaction on recall.
    const realBridgeQueue = new BridgeTurnQueue();
    h.scope.bridgeJsonlPath = '/tmp/r3-real-bridge.jsonl';
    h.scope.bridgeBaselineDone = true;
    h.scope.bridgeQueue = realBridgeQueue;
    h.scope.currentClaudePtyStartEvidence = () => undefined;
    h.scope.bridgeMarkPendingTurn = (
      messageText: string,
      preferredTurnId?: string,
      dispatchAttempt?: number,
    ) => {
      const id = preferredTurnId ?? 'bridge-r3';
      return realBridgeQueue.mark(id, makeFingerprint(messageText), Date.now(), messageText, dispatchAttempt);
    };
    h.scope.redactWorkerGroupHistory = (text: string, recalled: readonly string[]) => (
      recalled.includes('om_bg_r3') ? redactedContent : text
    );
    h.scope.rekeyPromptContextWithFallback = ({ nextPtyText }: { nextPtyText: string }) => ({ content: nextPtyText });
    h.scope.markTurnRetired = (turnId?: string) => { if (turnId) h.scope.retiredTurnIds.add(turnId); };
    h.store.stage({ chatId: 'oc_review', messageId: 'om_ctx_r3', sessionId: h.scope.sessionId, turnId: 'om_ctx_r3' });
    h.store.stage({ chatId: 'oc_review', messageId: 'om_bg_r3', sessionId: h.scope.sessionId, turnId: 'om_ctx_r3', context: true });
    const wired = attachRealSessionScope(h, {
      executions: [{ turnId: 'om_ctx_r3' }, { turnId: 'om_turn_2' }],
    });
    try {
      let recalledOnce = false;
      const origPaste = h.scope.backend.sendBracketedPaste;
      h.scope.backend.sendBracketedPaste = (text: string) => {
        const ok = origPaste(text);
        if (!recalledOnce) {
          recalledOnce = true;
          h.store.recall('oc_review', 'om_bg_r3');
        }
        return ok;
      };

      // 1. First flush vetoes before Enter after prepareNormalWrite marked the unredacted text.
      await h.flush();

      expect(h.keys).toEqual([]);
      expect(h.scope.pendingMessages.map((m: { turnId?: string }) => m.turnId)).toEqual(['om_ctx_r3']);
      // Must NOT leave an orphaned unstarted mark behind in BridgeTurnQueue!
      expect(realBridgeQueue.peek()).toEqual([]);

      // 2. Clear parked draft and retry flush -> marks & submits redacted text cleanly.
      for (const attempt of h.store.attempts(h.scope.sessionId)) {
        h.store.resolveAttempt(h.scope.sessionId, attempt.id, 'untouched');
      }
      h.scope.claudeForegroundParkedDraft = undefined;
      h.setComposerEmpty(true);
      h.scope.isPromptReady = true;

      await h.flush();

      expect(h.keys).toContain('Enter');
      expect(realBridgeQueue.peek().map(t => ({ turnId: t.turnId, started: t.started }))).toEqual([
        { turnId: 'om_ctx_r3', started: false },
      ]);

      // Ingest turn 1 transcript events and drain -> must cleanly empty queue with om_ctx_r3.
      realBridgeQueue.ingest([
        { type: 'user', uuid: 'u_t1', message: { role: 'user', content: redactedContent } } as TranscriptEvent,
        {
          type: 'assistant', uuid: 'a_t1', parentUuid: 'u_t1',
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer 1' }] },
        } as TranscriptEvent,
        { type: 'system', subtype: 'turn_duration', uuid: 'd_t1', parentUuid: 'a_t1', durationMs: 500 } as TranscriptEvent,
      ]);
      const drained1 = realBridgeQueue.drainEmittable({ terminalBoundary: true });
      expect(drained1.map(t => t.turnId)).toEqual(['om_ctx_r3']);
      expect(realBridgeQueue.peek()).toEqual([]);

      // 3. Submit subsequent normal human turn om_turn_2 -> must attribute & drain as om_turn_2, NOT local-*!
      h.scope.pendingMessages.push({ turnId: 'om_turn_2', content: 'follow up question two', trustedCaller: { senderType: 'user' } });
      h.scope.isPromptReady = true;
      await h.flush();

      realBridgeQueue.ingest([
        { type: 'user', uuid: 'u_t2', message: { role: 'user', content: 'follow up question two' } } as TranscriptEvent,
        {
          type: 'assistant', uuid: 'a_t2', parentUuid: 'u_t2',
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer 2' }] },
        } as TranscriptEvent,
        { type: 'system', subtype: 'turn_duration', uuid: 'd_t2', parentUuid: 'a_t2', durationMs: 500 } as TranscriptEvent,
      ]);
      const drained2 = realBridgeQueue.drainEmittable({ terminalBoundary: true });
      expect(drained2.map(t => t.turnId)).toEqual(['om_turn_2']);
      expect(realBridgeQueue.peek()).toEqual([]);
    } finally {
      wired.contractStore.close();
    }
  });
});
