/**
 * Generic adapter-declared active-turn steer capability and Antigravity steer
 * implementation:
 *  1) Antigravity adapter capability gating (`supportsActiveTurnSteer`,
 *     `screenAcceptsActiveTurnSteer`, `isAntigravityWorkingScreen` on
 *     `Press up to edit queued messages`);
 *  2) Worker generic steer admission (`usesAdapterActiveTurnSteer`,
 *     `adapterPromptMaySteer`) across all sources without CLI-name special cases;
 *  3) `strictAntigravityAbsorbedReplyText` extraction from `transcript_full.jsonl`;
 *  4) `CodexBridgeQueue` host-absorbs-member mode and `emitReadyCodexTurns`
 *     absorbed-reply settlement (same-route merge, silent-host `--quote` /
 *     pre-tool fallback / single follow-up, and recalled absorbed members).
 *
 * Run: bun x vitest run --project unit test/antigravity-steer.test.ts
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {}, WSClient: class {} }));

import {
  antigravityBridgeSpec,
  createAntigravityAdapter,
  isAntigravityActiveSteerComposerScreen,
  isAntigravityIdleComposerScreen,
  isAntigravityWorkingScreen,
} from '../src/adapters/cli/antigravity.js';
import { registerBot } from '../src/bot-registry.js';
import { strictAntigravityAbsorbedReplyText } from '../src/services/antigravity-transcript.js';
import { CodexBridgeQueue } from '../src/services/codex-bridge-queue.js';
import { normaliseForFingerprint } from '../src/services/bridge-turn-queue.js';
import * as gateModule from '../src/services/bridge-fallback-gate.js';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import {
  SILENT_REPLY_ROUTE,
  absorbedReplyFollowUpPrompt,
  absorbedReplyNote,
  needsSeparateAbsorbedAnswer,
  type AbsorbedReplyRoute,
} from '../src/core/absorbed-reply-route.js';
import { allowsAbsorbedMemberReply, workerReplyRouteFor } from '../src/core/absorbed-reply-dispatch.js';
import { absorbedMemberForReply } from '../src/core/session-marker.js';
import { SessionController } from '../src/core/session-controller.js';
import { resolveAbsorbedTurnCoverage, shouldFoldAbsorbedTurnReplyCard } from '../src/core/turn-absorption.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_setupWorkerHandlers, initWorkerPool } from '../src/core/worker-pool.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import * as sessionStore from '../src/services/session-store.js';
import { TurnExecutionClock } from '../src/services/turn-execution-clock.js';
import type { WorkerToDaemon } from '../src/types.js';
import { isDutyTurn } from '../src/utils/duty-turn.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-steer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const WORKING_SCREEN = [
  '● Executing command: sleep 8',
  '────────────────────',
  '>',
  '────────────────────',
  'esc to cancel   gemini-3.1-pro',
].join('\n');

const QUEUED_STEER_SCREEN = [
  '● Executing command: sleep 8',
  '▸ also check test status',
  '  ⎿  Sending to agent...',
  '────────────────────',
  '>',
  '────────────────────',
  '  Press up to edit queued messages',
  '● statusline-row',
].join('\n');

const IDLE_SCREEN_WITH_QUOTED_FOOTER = [
  'Here is the literal footer text: Press up to edit queued messages',
  '────────────────────',
  '>',
  '────────────────────',
  '? for shortcuts',
].join('\n');

const PERMISSION_DIALOG_SCREEN = [
  'Command',
  '──────────',
  'Requesting permission for:',
  '   echo hi',
  '',
  'Run this command?',
  '> 1. Yes, run command',
  '  2. No, cancel',
  '  ↑/↓ Navigate · tab Amend',
  'esc to cancel   gemini-3.1-pro',
].join('\n');

const WORKING_SCREEN_WITH_DRAFT = [
  '● Executing command: sleep 8',
  '────────────────────',
  '> unfinished manual draft',
  '────────────────────',
  'esc to cancel   gemini-3.1-pro',
].join('\n');

describe('Antigravity adapter active-turn steer capability', () => {
  it('enables supportsActiveTurnSteer only when queuedMessages=send-immediately is active', () => {
    const adapter = createAntigravityAdapter('/bin/echo');
    expect(adapter.supportsActiveTurnSteer?.()).toBe(false);

    const args1520 = adapter.buildArgs({
      sessionId: 'sid-steer-1',
      resume: false,
      cliVersion: '1.5.20',
      disableCliBypass: false,
    });
    expect(args1520).toContain('--settings');
    expect(adapter.supportsActiveTurnSteer?.()).toBe(true);

    // Reattach onto an older process downgrades active-turn steer dynamically.
    adapter.applySpawnOutcome?.({
      reattach: true,
      cliVersion: '1.5.20',
      reattachCliVersion: '1.5.4',
    });
    expect(adapter.supportsActiveTurnSteer?.()).toBe(false);

    // Fresh launch with disableCliBypass omits send-immediately and disables steer.
    adapter.buildArgs({
      sessionId: 'sid-steer-2',
      resume: false,
      cliVersion: '1.5.20',
      disableCliBypass: true,
    });
    expect(adapter.supportsActiveTurnSteer?.()).toBe(false);

    // Unknown or older CLI version disables steer.
    adapter.buildArgs({
      sessionId: 'sid-steer-3',
      resume: false,
      cliVersion: 'unknown',
      disableCliBypass: false,
    });
    expect(adapter.supportsActiveTurnSteer?.()).toBe(false);
  });

  it('recognizes Press up to edit queued messages as working and gates live steer composer safely', () => {
    expect(isAntigravityWorkingScreen(WORKING_SCREEN)).toBe(true);
    expect(isAntigravityWorkingScreen(QUEUED_STEER_SCREEN)).toBe(true);
    expect(isAntigravityWorkingScreen(IDLE_SCREEN_WITH_QUOTED_FOOTER)).toBe(false);

    expect(isAntigravityIdleComposerScreen(QUEUED_STEER_SCREEN)).toBe(false);
    expect(isAntigravityIdleComposerScreen(IDLE_SCREEN_WITH_QUOTED_FOOTER)).toBe(true);

    expect(isAntigravityActiveSteerComposerScreen(WORKING_SCREEN)).toBe(true);
    expect(isAntigravityActiveSteerComposerScreen(QUEUED_STEER_SCREEN)).toBe(true);
    expect(isAntigravityActiveSteerComposerScreen(IDLE_SCREEN_WITH_QUOTED_FOOTER)).toBe(false);
    expect(isAntigravityActiveSteerComposerScreen(PERMISSION_DIALOG_SCREEN)).toBe(false);
    expect(isAntigravityActiveSteerComposerScreen(WORKING_SCREEN_WITH_DRAFT)).toBe(false);
  });
});

describe('generic adapter active-turn steer admission in worker', () => {
  function admissionHarness(overrides: Record<string, unknown> = {}) {
    const authority = new ActiveTurnAuthority();
    authority.reserve({ turnId: 'trg_host_1', dispatchAttempt: 1 });
    authority.markStarted({ turnId: 'trg_host_1', dispatchAttempt: 1 });
    const scope: Record<string, unknown> = {
      usesClaudeForegroundFifo: () => false,
      lastInitConfig: { cliId: 'generic-steer-cli', adoptMode: false },
      effectiveBackendType: 'tmux',
      isRemoteBackendType: () => false,
      backend: { captureCurrentScreen: () => 'working-clean' },
      cliAdapter: {
        id: 'generic-steer-cli',
        supportsActiveTurnSteer: () => true,
        screenAcceptsActiveTurnSteer: (screen: string) => screen === 'working-clean',
      },
      currentBotmuxTurnId: 'trg_host_1',
      activeTurnAuthority: authority,
      isDutyTurn,
      privateTurnBlocksSuccessor: () => false,
      runtimePtyInputPolicy: () => ({ supportsTypeAhead: true, allowBackToBackWrites: false }),
      backgroundAuthorityHold: { isIdleWaiting: () => false, isWakeActive: () => false },
      directRpcTurnBlocksTypeAhead: () => false,
      programStatusBlockedHoldsTypeAhead: () => false,
      currentTurnHasFinalEvidence: () => false,
      currentInputDeliveryQuarantine: () => undefined,
      ...overrides,
    };
    scope.usesAdapterActiveTurnSteer = loadWorkerFunction('usesAdapterActiveTurnSteer', scope);
    scope.adapterPromptMaySteer = loadWorkerFunction('adapterPromptMaySteer', scope);
    return {
      usesAdapterActiveTurnSteer: scope.usesAdapterActiveTurnSteer as () => boolean,
      adapterPromptMaySteer: scope.adapterPromptMaySteer as (item: Record<string, unknown>) => boolean,
    };
  }

  it('steers a source append until final evidence or an outstanding write blocks it', () => {
    const input = { turnId: 'trg_proposal_source', noReplay: true, content: 'one more detail' };
    expect(admissionHarness().adapterPromptMaySteer(input)).toBe(true);
    expect(admissionHarness({ currentTurnHasFinalEvidence: () => true }).adapterPromptMaySteer(input)).toBe(false);
    expect(admissionHarness({ currentInputDeliveryQuarantine: () => ({}) }).adapterPromptMaySteer(input)).toBe(false);
  });

  it('admits ordinary IM and durable turns while respecting explicit queueAfterActiveTurn', () => {
    const h = admissionHarness();
    expect(h.usesAdapterActiveTurnSteer()).toBe(true);
    expect(h.adapterPromptMaySteer({ turnId: 'om_human_1', content: 'follow up question' })).toBe(true);
    expect(h.adapterPromptMaySteer({ turnId: 'trg_bridge_2', dispatchAttempt: 1, content: 'bridge message' })).toBe(true);
    expect(h.adapterPromptMaySteer({ turnId: 'sched_task_1', content: 'scheduled check' })).toBe(true);
    expect(h.adapterPromptMaySteer({ turnId: 'sched_task_1', queueAfterActiveTurn: true, content: 'scheduled check' })).toBe(false);
  });

  it('rejects slash commands, duty turns, absorbed follow-ups, quarantined/blocked states, and unsafe screens', () => {
    const h = admissionHarness();
    expect(h.adapterPromptMaySteer({ turnId: 'om_cmd', content: '/compact' })).toBe(false);
    expect(h.adapterPromptMaySteer({ turnId: 'trg_duty_1', content: 'internal guidance' })).toBe(false);
    expect(h.adapterPromptMaySteer({ turnId: 'om_fu', content: 'answer now', absorbedReplyFollowUp: true })).toBe(false);
    expect(h.adapterPromptMaySteer({ turnId: 'trg_host_1', content: 'same turn' })).toBe(false);

    expect(admissionHarness({ currentBotmuxTurnId: 'trg_duty_host' }).adapterPromptMaySteer({ turnId: 'om_1', content: 'hi' })).toBe(false);
    expect(admissionHarness({ runtimePtyInputPolicy: () => ({ supportsTypeAhead: false }) }).adapterPromptMaySteer({ turnId: 'om_1', content: 'hi' })).toBe(false);
    expect(admissionHarness({ programStatusBlockedHoldsTypeAhead: () => true }).adapterPromptMaySteer({ turnId: 'om_1', content: 'hi' })).toBe(false);
    expect(admissionHarness({ currentInputDeliveryQuarantine: () => ({ turnId: 'trg_host_1' }) }).adapterPromptMaySteer({ turnId: 'om_1', content: 'hi' })).toBe(false);
    expect(admissionHarness({ backend: { captureCurrentScreen: () => 'dialog-blocked' } }).adapterPromptMaySteer({ turnId: 'om_1', content: 'hi' })).toBe(false);
    expect(admissionHarness({ cliAdapter: { id: 'generic-steer-cli', supportsActiveTurnSteer: () => false } }).adapterPromptMaySteer({ turnId: 'om_1', content: 'hi' })).toBe(false);
  });
});

describe('strictAntigravityAbsorbedReplyText', () => {
  const userLine = (step: number, text: string) => JSON.stringify({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
  });
  const plannerLine = (step: number, content: string, toolCalls?: unknown[]) => JSON.stringify({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  });
  const genericDone = (step: number, content: string) => JSON.stringify({
    step_index: step,
    source: 'TOOL',
    type: 'GENERIC',
    status: 'DONE',
    content,
  });

  function writeTranscript(name: string, lines: string[]): { path: string; offsets: number[] } {
    const filePath = join(dir, name);
    const offsets: number[] = [];
    let offset = 0;
    const chunks: string[] = [];
    for (const line of lines) {
      offsets.push(offset);
      const entry = `${line}\n`;
      chunks.push(entry);
      offset += Buffer.byteLength(entry, 'utf8');
    }
    writeFileSync(filePath, chunks.join(''));
    return { path: filePath, offsets };
  }

  it('extracts pre-tool answer after an in-flight tool completes and stops at the next tool call', () => {
    const { path, offsets } = writeTranscript('pre-tool-answer.jsonl', [
      userLine(0, 'host task'),
      plannerLine(1, '', [{ name: 'run_command', args: { CommandLine: 'sleep 8' } }]),
      userLine(2, 'quick question while running'),
      genericDone(3, 'STEP1_OK'),
      plannerLine(4, 'Quick answer: 42.', [{ name: 'run_command', args: { CommandLine: 'echo resume host' } }]),
      genericDone(5, 'resume host'),
      plannerLine(6, 'Internal host summary that must not leak'),
    ]);

    const reply = strictAntigravityAbsorbedReplyText(`${path}:${offsets[2]}`);
    expect(reply?.text).toBe('Quick answer: 42.');
    expect(reply?.lastUuid).toBe(`${path}:${offsets[4]}`);
  });

  it('returns undefined when the model calls a tool first so silent host summary never leaks', () => {
    const { path, offsets } = writeTranscript('tool-first-no-leak.jsonl', [
      userLine(0, 'silent host task'),
      userLine(1, 'human follow up'),
      plannerLine(2, '', [{ name: 'run_command', args: { CommandLine: 'echo work' } }]),
      genericDone(3, 'work'),
      plannerLine(4, 'Silent host internal summary'),
    ]);

    expect(strictAntigravityAbsorbedReplyText(`${path}:${offsets[1]}`)).toBeUndefined();
  });

  it('shares the pre-tool answer across inputs folded together before model output', () => {
    const { path, offsets } = writeTranscript('batch-fold.jsonl', [
      userLine(0, 'host'),
      userLine(1, 'follow up one'),
      userLine(2, 'follow up two'),
      plannerLine(3, 'Answering both follow-ups cleanly.'),
    ]);

    expect(strictAntigravityAbsorbedReplyText(`${path}:${offsets[1]}`)?.text).toBe('Answering both follow-ups cleanly.');
    expect(strictAntigravityAbsorbedReplyText(`${path}:${offsets[2]}`)?.text).toBe('Answering both follow-ups cleanly.');
  });
});

describe('CodexBridgeQueue host-absorbs-member + emitReadyCodexTurns settlement', () => {
  function settlementHarness(opts: {
    hostTurnId: string;
    hostAttempt?: number;
    memberTurnId: string;
    memberAttempt?: number;
    routes: Record<string, AbsorbedReplyRoute>;
    ownFinals?: string[];
    recalled?: string[];
    transcriptLines: string[];
    hostFinalText: string;
    hostTerminalStatus?: 'completed' | 'failed' | 'ambiguous';
    extractOffsetIndex?: number;
  }) {
    const filePath = join(dir, `settle-${Math.random().toString(36).slice(2)}.jsonl`);
    const offsets: number[] = [];
    let offset = 0;
    writeFileSync(filePath, opts.transcriptLines.map(line => {
      offsets.push(offset);
      const row = `${line}\n`;
      offset += Buffer.byteLength(row, 'utf8');
      return row;
    }).join(''));

    const now = Date.now();
    const queue = new CodexBridgeQueue(() => now);
    queue.setActiveTurnSteerAbsorption(true);

    const hostPrompt = 'run host task';
    const memberPrompt = 'steered follow up';
    queue.mark(opts.hostTurnId, hostPrompt, now - 200, opts.hostAttempt);
    queue.mark(opts.memberTurnId, memberPrompt, now - 100, opts.memberAttempt);

    const foldOffset = offsets[opts.extractOffsetIndex ?? 1] ?? 0;
    queue.ingest([
      { uuid: `${filePath}:${offsets[0] ?? 0}`, timestampMs: now - 150, kind: 'user', text: normaliseForFingerprint(hostPrompt) },
      { uuid: `${filePath}:${foldOffset}`, timestampMs: now - 50, kind: 'user', text: normaliseForFingerprint(memberPrompt) },
    ]);

    // Verify host absorbed member without dropping host.
    expect(queue.absorbedHostFor(opts.memberTurnId, opts.memberAttempt)).toEqual({
      hostTurnId: opts.hostTurnId,
      ...(opts.hostAttempt !== undefined ? { hostDispatchAttempt: opts.hostAttempt } : {}),
    });

    queue.ingest([
      opts.hostTerminalStatus && opts.hostTerminalStatus !== 'completed'
        ? { uuid: `${filePath}:abort`, timestampMs: now, kind: 'turn_aborted', text: '', terminalErrorCode: 'structured_turn_aborted' }
        : { uuid: `${filePath}:final`, timestampMs: now, kind: 'assistant_final', text: opts.hostFinalText },
    ]);

    const sent: Array<Record<string, unknown>> = [];
    const terminals: Array<Record<string, unknown>> = [];
    const followUps: Array<{ turnId: string; dispatchAttempt?: number }> = [];
    const droppedQueued: string[] = [];

    const scope: Record<string, unknown> = {
      ...gateModule,
      codexBridgeQueue: queue,
      recoverTraexQuotaTurn: () => false,
      workerSessionEventScope: undefined,
      lastInitConfig: { cliId: 'antigravity', adoptMode: false, chatId: 'oc_room', rootMessageId: 'om_root' },
      cliAdapter: { id: 'antigravity', bridgeSpec: antigravityBridgeSpec },
      sessionId: 'sid-settle',
      readSendMarkers: () => [],
      zeroPromptTerminalSync: () => false,
      universalOutputHandoff: false,
      checkpointCodexAdoptRecovery: () => {},
      checkpointStructuredBridgeRecovery: () => {},
      structuredBridgeIs: (id: string) => id === 'antigravity',
      armPostTerminalInputFence: () => {},
      isExistingAppServerSharedBridge: () => false,
      modelRemovalReceiptKey: (turnId: string, attempt?: number) => `${turnId}:${attempt ?? ''}`,
      modelRemovalReceipts: new Map(),
      cliSpawnGeneration: 1,
      isModelRemovalAbort: () => false,
      CODEX_MODEL_UNAVAILABLE_ERROR_CODE: 'codex_model_unavailable',
      replyDeliveryMode: () => 'send',
      frozenImReplyTurn: () => false,
      log: () => {},
      bridgeTurnOutcome: () => 'answered',
      traexModelAccessSwitchNotice: undefined,
      attributableExplicitReplyMarkersForTurnWindow: () => [],
      notifyExplicitRepliesObserved: () => {},
      deliveredFinalFailureNoticeSuppressed: () => false,
      usageLimitTracker: { noteTurnCompleted: () => {} },
      failedBridgeFailureText: () => 'failed',
      emptyCompletedBridgeFallbackContent: () => '',
      send: (msg: Record<string, unknown>) => sent.push(msg),
      releaseInputDeliveryQuarantineForStructuredTerminal: () => {},
      retireRpcLifecycleFromStructuredTerminal: () => {},
      retireStructuredTurnAttribution: () => {},
      turnReplyRoutes: new Map(),
      TURN_REPLY_ROUTES_MAX: 64,
      needsSeparateAbsorbedAnswer,
      absorbedInputRecalled: (turnId: string) => (opts.recalled ?? []).includes(turnId),
      absorbedOwnFinalDelivered: (turn: { turnId: string }) => (opts.ownFinals ?? []).includes(turn.turnId),
      queueAbsorbedReplyFollowUp: (member: { turnId: string; dispatchAttempt?: number }) => {
        followUps.push({ turnId: member.turnId, dispatchAttempt: member.dispatchAttempt });
      },
      dropQueuedTurnRecord: (turnId: string) => { droppedQueued.push(turnId); return true; },
      writeCliPidMarker: () => {},
      emitTurnTerminal: (
        turnId: string,
        status: string,
        errorCode?: string,
        dispatchAttempt?: number,
        outputDisposition?: string,
        _retryable?: unknown,
        _completedAtMs?: unknown,
        _errorDetail?: unknown,
        _contFail?: unknown,
        _provTiming?: unknown,
        _composerRefusal?: unknown,
        mergedTurnMeta?: Record<string, unknown>,
      ) => {
        terminals.push({
          turnId,
          status,
          ...(errorCode ? { errorCode } : {}),
          ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
          ...(outputDisposition ? { outputDisposition } : {}),
          ...(mergedTurnMeta ? { mergedTurnMeta } : {}),
        });
      },
    };
    scope.turnReplyRouteKey = loadWorkerFunction('turnReplyRouteKey', scope);
    scope.turnReplyRoute = loadWorkerFunction('turnReplyRoute', scope);
    scope.absorbedInputNeedsOwnAnswer = loadWorkerFunction('absorbedInputNeedsOwnAnswer', scope);
    const rememberTurnReplyRoute = loadWorkerFunction<(msg: Record<string, unknown>) => void>('rememberTurnReplyRoute', scope);
    for (const [turnId, route] of Object.entries(opts.routes)) {
      rememberTurnReplyRoute({
        turnId,
        ...(turnId === opts.hostTurnId && opts.hostAttempt !== undefined ? { dispatchAttempt: opts.hostAttempt } : {}),
        ...(turnId === opts.memberTurnId && opts.memberAttempt !== undefined ? { dispatchAttempt: opts.memberAttempt } : {}),
        ...route,
      });
    }

    const emitReadyCodexTurns = loadWorkerFunction<() => void>('emitReadyCodexTurns', scope);
    emitReadyCodexTurns();
    return { sent, terminals, followUps, droppedQueued };
  }

  const userRow = (step: number, body: string) => JSON.stringify({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${body}\n</USER_REQUEST>`,
  });
  const plannerRow = (step: number, content: string, toolCalls?: unknown[]) => JSON.stringify({
    step_index: step,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
  });

  it('merges same-route loud host and steered member into one reply with terminals for both and zero duplicates', () => {
    const res = settlementHarness({
      hostTurnId: 'om_host',
      memberTurnId: 'om_member',
      routes: {
        om_host: { replyRoute: 'thread:om_root', needsReply: true },
        om_member: { replyRoute: 'thread:om_root', needsReply: true },
      },
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, 'Combined answer covering both host and follow-up.'),
      ],
      hostFinalText: 'Combined answer covering both host and follow-up.',
    });

    const finals = res.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({
      turnId: 'om_host',
      content: 'Combined answer covering both host and follow-up.',
      absorbedTurnIds: ['om_member'],
    });
    expect(res.followUps).toEqual([]);
    expect(res.terminals).toEqual([
      { turnId: 'om_host', status: 'completed', mergedTurnMeta: { absorbedTurnIds: ['om_member'] } },
      { turnId: 'om_member', status: 'completed', mergedTurnMeta: { absorbedIntoTurnId: 'om_host', absorbedCoverage: 'host_execution' } },
    ]);
  });

  it('settles silent durable host + human member answered via botmux send --quote with zero duplicate fallback', () => {
    const res = settlementHarness({
      hostTurnId: 'trg_host',
      hostAttempt: 1,
      memberTurnId: 'om_human',
      routes: {
        trg_host: { replyRoute: SILENT_REPLY_ROUTE },
        om_human: { replyRoute: 'thread:om_root', needsReply: true },
      },
      ownFinals: ['om_human'],
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, '', [{ name: 'run_command', args: { CommandLine: 'botmux send --quote om_human "answered"' } }]),
        plannerRow(3, 'BOTMUX_NOTHING_TO_SEND'),
      ],
      hostFinalText: 'BOTMUX_NOTHING_TO_SEND',
    });

    expect(res.sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(res.followUps).toEqual([]);
    expect(res.terminals).toEqual([
      { turnId: 'trg_host', status: 'completed', dispatchAttempt: 1, outputDisposition: 'nothing_to_send' },
      {
        turnId: 'om_human',
        status: 'completed',
        outputDisposition: 'explicit_final_delivered',
        mergedTurnMeta: { absorbedIntoTurnId: 'trg_host', absorbedIntoDispatchAttempt: 1, absorbedCoverage: 'settled', supersededFinalDelivered: true },
      },
    ]);
  });

  it('answers silent-host member from pre-tool text without leaking host internal summary', () => {
    const res = settlementHarness({
      hostTurnId: 'trg_host',
      hostAttempt: 2,
      memberTurnId: 'om_human',
      routes: {
        trg_host: { replyRoute: SILENT_REPLY_ROUTE },
        om_human: { replyRoute: 'thread:om_root', needsReply: true },
      },
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, 'Direct answer to human question.', [{ name: 'run_command', args: { CommandLine: 'echo continue host' } }]),
        plannerRow(3, 'Internal trigger wrap-up summary'),
      ],
      hostFinalText: 'Internal trigger wrap-up summary',
    });

    const memberFinals = res.sent.filter(m => m.type === 'final_output' && m.turnId === 'om_human');
    expect(memberFinals).toHaveLength(1);
    expect(memberFinals[0]).toMatchObject({
      turnId: 'om_human',
      content: 'Direct answer to human question.',
      absorbedHost: { turnId: 'trg_host', dispatchAttempt: 2 },
    });
    expect(res.followUps).toEqual([]);
    expect(res.terminals).toContainEqual({
      turnId: 'om_human',
      status: 'completed',
      mergedTurnMeta: { absorbedIntoTurnId: 'trg_host', absorbedIntoDispatchAttempt: 2 },
    });
  });

  it('queues a single follow-up turn when silent host finishes without answering the absorbed human member', () => {
    const res = settlementHarness({
      hostTurnId: 'trg_host',
      hostAttempt: 1,
      memberTurnId: 'om_human',
      routes: {
        trg_host: { replyRoute: SILENT_REPLY_ROUTE },
        om_human: { replyRoute: 'thread:om_root', needsReply: true },
      },
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, '', [{ name: 'run_command', args: { CommandLine: 'echo work' } }]),
        plannerRow(3, 'Internal silent host summary'),
      ],
      hostFinalText: 'Internal silent host summary',
    });

    expect(res.sent.filter(m => m.type === 'final_output' && m.turnId === 'om_human')).toEqual([]);
    expect(res.followUps).toEqual([{ turnId: 'om_human', dispatchAttempt: undefined }]);
    // Host settles immediately; member terminal is deferred to its follow-up turn.
    expect(res.terminals).toEqual([
      { turnId: 'trg_host', status: 'completed', dispatchAttempt: 1 },
    ]);
  });

  it('does not answer or queue follow-up for a recalled absorbed member', () => {
    const res = settlementHarness({
      hostTurnId: 'trg_host',
      hostAttempt: 1,
      memberTurnId: 'om_recalled',
      routes: {
        trg_host: { replyRoute: SILENT_REPLY_ROUTE },
        om_recalled: { replyRoute: 'thread:om_root', needsReply: true },
      },
      recalled: ['om_recalled'],
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, 'Would have been answer'),
      ],
      hostFinalText: 'BOTMUX_NOTHING_TO_SEND',
    });

    expect(res.sent.filter(m => m.type === 'final_output' && m.turnId === 'om_recalled')).toEqual([]);
    expect(res.followUps).toEqual([]);
    expect(res.terminals).toEqual([
      {
        turnId: 'trg_host',
        status: 'completed',
        dispatchAttempt: 1,
        outputDisposition: 'nothing_to_send',
        mergedTurnMeta: { absorbedTurnIds: ['om_recalled'] },
      },
      {
        turnId: 'om_recalled',
        status: 'completed',
        outputDisposition: 'nothing_to_send',
        mergedTurnMeta: { absorbedIntoTurnId: 'trg_host', absorbedIntoDispatchAttempt: 1, absorbedCoverage: 'host_execution' },
      },
    ]);
  });

  it('answers a same-route member separately when the loud host final omits its pre-tool answer', () => {
    const res = settlementHarness({
      hostTurnId: 'om_host',
      memberTurnId: 'om_member',
      routes: {
        om_host: { replyRoute: 'thread:om_root', needsReply: true },
        om_member: { replyRoute: 'thread:om_root', needsReply: true },
      },
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, 'Side question answer: running gemini-3.1-pro.', [{ name: 'run_command', args: { CommandLine: 'echo finish' } }]),
        plannerRow(3, 'Host task finished cleanly.'),
      ],
      hostFinalText: 'Host task finished cleanly.',
    });

    const finals = res.sent.filter(m => m.type === 'final_output');
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({ turnId: 'om_host', content: 'Host task finished cleanly.' });
    expect(finals[0]!.absorbedTurnIds).toBeUndefined();
    expect(finals[1]).toMatchObject({
      turnId: 'om_member',
      content: 'Side question answer: running gemini-3.1-pro.',
      absorbedHost: { turnId: 'om_host' },
    });
    expect(res.followUps).toEqual([]);
  });

  it('treats bare BOTMUX_NOTHING_TO_SEND after a silent-host fold as unanswered and queues follow-up', () => {
    const res = settlementHarness({
      hostTurnId: 'trg_host',
      hostAttempt: 1,
      memberTurnId: 'om_human',
      routes: {
        trg_host: { replyRoute: SILENT_REPLY_ROUTE },
        om_human: { replyRoute: 'thread:om_root', needsReply: true },
      },
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, 'BOTMUX_NOTHING_TO_SEND'),
      ],
      hostFinalText: 'BOTMUX_NOTHING_TO_SEND',
    });

    expect(res.sent.filter(m => m.type === 'final_output')).toEqual([]);
    expect(res.followUps).toEqual([{ turnId: 'om_human', dispatchAttempt: undefined }]);
    expect(res.terminals).toEqual([
      { turnId: 'trg_host', status: 'completed', dispatchAttempt: 1, outputDisposition: 'nothing_to_send' },
    ]);
  });

  it('unifies B3 non-om_ Router proposal absorbed routing with Antigravity steer note, quote, emission, and follow-up', () => {
    const ds = {
      chatId: 'oc_group_1',
      larkAppId: 'cli_bot',
      scope: 'thread',
      chatType: 'group',
      session: {
        sessionId: 'sess-agy-b3',
        larkAppId: 'cli_bot',
        scope: 'thread',
        chatId: 'oc_group_1',
        rootMessageId: 'om_root',
        turnReplyContexts: {
          trg_router_prop: {
            target: { mode: 'thread', rootMessageId: 'om_root' },
            sourceMessageId: 'om_human_router_1',
          },
        },
      },
      silentScheduledTurns: new Map([['trg_silent_host', Date.now()]]),
    } as any;

    const hostRoute = workerReplyRouteFor(ds, 'trg_silent_host', undefined, 1);
    const routerRoute = workerReplyRouteFor(ds, 'trg_router_prop', undefined, 1);
    expect(hostRoute).toEqual({ replyRoute: SILENT_REPLY_ROUTE });
    expect(routerRoute).toMatchObject({
      needsReply: true,
      replySourceMessageId: 'om_human_router_1',
    });

    // 1. Steer write appends `<botmux_absorbed_reply>` quoting the IM `om_` sourceMessageId.
    const routes = new Map<string, AbsorbedReplyRoute>([
      [`${'trg_silent_host'}\0${1}`, hostRoute],
      [`${'trg_router_prop'}\0${1}`, routerRoute],
    ]);
    const pendingMessages: any[] = [];
    const scope: Record<string, any> = {
      turnReplyRouteKey: (turnId: string, attempt?: number) => `${turnId}\0${attempt ?? ''}`,
      turnReplyRoute: (turnId: string, attempt?: number) => routes.get(`${turnId}\0${attempt ?? ''}`),
      needsSeparateAbsorbedAnswer,
      absorbedReplyNote,
      absorbedReplyFollowUpPrompt,
      absorbedReplyFollowUpPending: new Set<string>(),
      queuedTypeAheadTurns: [],
      pendingMessages,
      log: vi.fn(),
      flushPending: vi.fn(async () => {}),
    };
    scope.absorbedInputNeedsOwnAnswer = loadWorkerFunction('absorbedInputNeedsOwnAnswer', scope);
    const appendAbsorbedReplyNote = loadWorkerFunction('appendAbsorbedReplyNote', scope);
    const queueAbsorbedReplyFollowUp = loadWorkerFunction('queueAbsorbedReplyFollowUp', scope);

    const steeredItem = { turnId: 'trg_router_prop', dispatchAttempt: 1, content: 'router proposal question' };
    appendAbsorbedReplyNote(steeredItem, { turnId: 'trg_silent_host', dispatchAttempt: 1 });
    expect(steeredItem.content).toContain('<botmux_absorbed_reply>');
    expect(steeredItem.content).toContain('botmux send --quote om_human_router_1 --response-kind final');

    // 2. CLI `--quote om_human_router_1` resolves back to the absorbed Router proposal member.
    const matchedMember = absorbedMemberForReply(
      {
        sessionId: 'sess-agy-b3',
        turnId: 'trg_silent_host',
        dispatchAttempt: 1,
        queuedTurns: [{
          turnId: 'trg_router_prop',
          dispatchAttempt: 1,
          inputConsumed: true,
          absorbedIntoTurnId: 'trg_silent_host',
          absorbedIntoDispatchAttempt: 1,
        }],
      } as any,
      'om_human_router_1',
      turnId => ds.session.turnReplyContexts?.[turnId]?.sourceMessageId,
    );
    expect(matchedMember?.turnId).toBe('trg_router_prop');

    // 3. Pre-tool absorbed reply emitted by `emitReadyCodexTurns` is admitted by `allowsAbsorbedMemberReply`.
    const res = settlementHarness({
      hostTurnId: 'trg_silent_host',
      hostAttempt: 1,
      memberTurnId: 'trg_router_prop',
      memberAttempt: 1,
      routes: {
        trg_silent_host: hostRoute,
        trg_router_prop: routerRoute,
      },
      transcriptLines: [
        userRow(0, 'silent host task'),
        userRow(1, 'router proposal question'),
        plannerRow(2, 'Direct answer to Router proposal.', [{ name: 'run_command', args: { CommandLine: 'echo done' } }]),
        plannerRow(3, 'Silent host internal wrap-up'),
      ],
      hostFinalText: 'Silent host internal wrap-up',
    });
    const memberFinal = res.sent.find(m => m.type === 'final_output' && m.turnId === 'trg_router_prop');
    expect(memberFinal).toMatchObject({
      turnId: 'trg_router_prop',
      dispatchAttempt: 1,
      content: 'Direct answer to Router proposal.',
      absorbedHost: { turnId: 'trg_silent_host', dispatchAttempt: 1 },
    });
    expect(allowsAbsorbedMemberReply(ds, {
      sessionId: 'sess-agy-b3',
      turnId: 'trg_router_prop',
      absorbedHost: { turnId: 'trg_silent_host', dispatchAttempt: 1 },
    })).toBe(true);

    // 4. Unanswered Router proposal queues a follow-up prompt naming `om_human_router_1`.
    queueAbsorbedReplyFollowUp({ turnId: 'trg_router_prop', dispatchAttempt: 1 });
    expect(pendingMessages).toHaveLength(1);
    expect(pendingMessages[0]).toMatchObject({
      turnId: 'trg_router_prop',
      dispatchAttempt: 1,
      absorbedReplyFollowUp: true,
    });
    expect(pendingMessages[0].content).toContain('om_human_router_1');
  });

  it('F1A: Antigravity absorbed follow-ups (native om_ and Router trg_) flush cleanly under real WorkerSessionEventScope without duplicate turn_execution_started', async () => {
    const { scope, flush } = workerSubmitHarness();
    const written: string[] = [];
    const sent: Array<Record<string, unknown>> = [];
    const contractDir = mkdtempSync(join(dir, 'agy-f1a-contract-'));
    const contractStore = new SessionContractStore(contractDir, 'cli_agy_f1a');
    try {
      const ds = {
        larkAppId: 'cli_agy_f1a',
        chatId: 'oc_agy_room',
        cliReadyGeneration: 0,
        session: { sessionId: scope.sessionId, status: 'active', cliId: 'antigravity' },
        initConfig: { cliId: 'antigravity', backendType: 'tmux' },
      } as unknown as DaemonSession;
      const controller = new SessionController(ds, contractStore);
      const bootstrap = controller.bindWorker(1);
      const workerRef = bootstrap.worker;
      const eventScope = new WorkerSessionEventScope(bootstrap.session, workerRef);
      const binding = eventScope.beginRuntime(undefined, 'phys-agy-1');
      const runtime = controller.reserveBinding(binding.bindingId, workerRef);
      controller.bindRuntime(binding.bindingId, workerRef, {
        backend: 'tmux',
        physicalId: 'phys-agy-1',
        nativeSessionId: 'native-agy-1',
        proof: 'process_start',
      });
      eventScope.assign(binding.bindingId, runtime);

      const execNative = controller.admitInput('om_agy_f1a');
      const execRouter = controller.admitInput('trg_agy_f1a', 1);
      eventScope.noteAdmission({ ref: execNative, phase: 'queued' });
      eventScope.noteAdmission({ ref: execRouter, phase: 'queued' });

      scope.lastInitConfig = { cliId: 'antigravity', larkAppId: 'cli_agy_f1a', chatId: 'oc_agy_room' };
      scope.cliAdapter = {
        id: 'antigravity',
        reliableTurnTerminal: true,
        supportsActiveTurnSteer: () => true,
        writeInput: vi.fn(async (_handle: unknown, text: string) => {
          written.push(text);
          return { submitted: true };
        }),
      };
      scope.shouldStopPendingBatch = () => false;
      scope.armAntigravityCotForTurn = () => {};
      scope.resolveAntigravityProofTranscriptPath = () => undefined;
      scope.resolveAntigravityTranscriptPath = () => undefined;
      scope.turnReplyRoutes = new Map<string, AbsorbedReplyRoute>();
      scope.TURN_REPLY_ROUTES_MAX = 64;
      scope.absorbedReplyFollowUpPending = new Set<string>();
      scope.absorbedReplyFollowUpPrompt = absorbedReplyFollowUpPrompt;
      scope.absorbedReplyNote = absorbedReplyNote;
      scope.needsSeparateAbsorbedAnswer = needsSeparateAbsorbedAnswer;
      scope.workerSessionEventScope = eventScope;
      scope.turnExecutionClock = new TurnExecutionClock();
      scope.pendingTurnExecutionStart = undefined;
      scope.send = (msg: Record<string, unknown>) => {
        sent.push(msg);
        if (msg.type === 'turn_execution_started' && typeof msg.turnId === 'string') {
          const origin = eventScope.origin(msg.turnId, msg.dispatchAttempt as number | undefined);
          controller.ingest({ ...msg, sessionContract: eventScope.envelope(origin) }, workerRef);
        }
      };
      for (const name of [
        'turnReplyRouteKey',
        'turnReplyRoute',
        'rememberTurnReplyRoute',
        'markTurnExecutionStart',
        'queueAbsorbedReplyFollowUp',
      ]) {
        scope[name] = loadWorkerFunction(name, scope);
      }

      scope.rememberTurnReplyRoute({
        turnId: 'om_agy_f1a', replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_agy_f1a',
      });
      scope.rememberTurnReplyRoute({
        turnId: 'trg_agy_f1a', dispatchAttempt: 1, replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_agy_router_src',
      });
      scope.pendingMessages.splice(0, scope.pendingMessages.length,
        { turnId: 'om_agy_f1a', content: 'agy native msg' },
        { turnId: 'trg_agy_f1a', dispatchAttempt: 1, content: 'agy router msg' },
      );

      // Initial submission records both in WorkerSessionEventScope.
      await flush();
      expect(written).toEqual(['agy native msg', 'agy router msg']);
      expect(sent.filter(m => m.type === 'turn_execution_started')).toHaveLength(2);
      expect(sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);

      for (const exec of [execNative, execRouter]) {
        const origin = eventScope.origin(exec.turnId, exec.dispatchAttempt);
        expect(controller.ingest({
          type: 'native_input_consumed',
          turnId: exec.turnId,
          ...(exec.dispatchAttempt !== undefined ? { dispatchAttempt: exec.dispatchAttempt } : {}),
          sessionContract: eventScope.envelope(origin),
        }, workerRef).kind).toBe('current');
        eventScope.noteAdmission({ ref: exec, runtime, phase: 'accepted' });
      }

      // Queue follow-ups and flush under real scope.
      scope.flushPending = async () => {};
      scope.queueAbsorbedReplyFollowUp({ turnId: 'om_agy_f1a' });
      scope.queueAbsorbedReplyFollowUp({ turnId: 'trg_agy_f1a', dispatchAttempt: 1 });
      scope.flushPending = flush;
      scope.isPromptReady = true;

      await flush();

      expect(sent.filter(m => m.type === 'turn_input_rejected')).toEqual([]);
      expect(written).toHaveLength(4);
      expect(written[2]).toContain('om_agy_router_src');
      expect(written[3]).toContain('om_agy_f1a');
      expect(sent.filter(m => m.type === 'turn_execution_started')).toHaveLength(2);
      expect(contractStore.execution(controller.ref, execNative.executionId)?.phase).toBe('accepted');
      expect(contractStore.execution(controller.ref, execRouter.executionId)?.phase).toBe('accepted');
    } finally {
      contractStore.close();
    }
  });

  it('F2: emitReadyCodexTurns populates absorbedCoverage so shouldFoldAbsorbedTurnReplyCard and daemon worker-pool fold the merged member cleanly', async () => {
    const res = settlementHarness({
      hostTurnId: 'om_host_fold',
      memberTurnId: 'om_member_fold',
      routes: {
        om_host_fold: { replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_host_fold' },
        om_member_fold: { replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_member_fold' },
      },
      transcriptLines: [
        userRow(0, 'run host task'),
        userRow(1, 'steered follow up'),
        plannerRow(2, 'Combined answer for host and member.'),
      ],
      hostFinalText: 'Combined answer for host and member.',
    });

    const hostTerminal = res.terminals.find(t => t.turnId === 'om_host_fold') as any;
    const memberTerminal = res.terminals.find(t => t.turnId === 'om_member_fold') as any;
    expect(hostTerminal?.mergedTurnMeta).toEqual({ absorbedTurnIds: ['om_member_fold'] });
    expect(memberTerminal?.mergedTurnMeta).toEqual({
      absorbedIntoTurnId: 'om_host_fold',
      absorbedCoverage: 'host_execution',
    });

    // 1. Direct contract check via shouldFoldAbsorbedTurnReplyCard.
    expect(shouldFoldAbsorbedTurnReplyCard({
      turnId: 'om_member_fold',
      absorbedIntoTurnId: memberTerminal.mergedTurnMeta?.absorbedIntoTurnId,
      absorbedCoverage: memberTerminal.mergedTurnMeta?.absorbedCoverage,
      status: memberTerminal.status,
      scope: 'thread',
      privateReply: false,
      memberHasCrossChatOrigin: false,
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      sameDestination: true,
    })).toBe(true);

    // 2. End-to-end daemon worker-pool turn_terminal handling in unified reply-card mode:
    //    host delivers its final carrier, then host + member terminals arrive from emitReadyCodexTurns.
    const app = 'agy-f2-fold-test';
    sessionStore.init(app);
    registerBot({
      larkAppId: app,
      larkAppSecret: 'fixture',
      cliId: 'antigravity',
      allowedUsers: ['ou_fixture'],
      replyCardMode: 'unified',
    });
    const postedReplies: Array<{ turnId?: string; body: string }> = [];
    initWorkerPool({
      sessionReply: vi.fn(async (_rootId: string, body: string, _msgType: string, _appId: string, turnId?: string) => {
        postedReplies.push({ turnId, body });
        return `om_posted_${postedReplies.length}`;
      }),
      getSessionWorkingDir: () => process.cwd(),
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const session = sessionStore.createSession('oc_agy_fold', 'om_root', 'fixture', 'group', 'thread');
    session.cliId = 'antigravity';
    session.workerGeneration = 1;
    session.turnReplyContexts = {
      om_host_fold: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: 'om_host_fold' },
      om_member_fold: { target: { mode: 'thread', rootMessageId: 'om_root' }, sourceMessageId: 'om_member_fold' },
    };
    const worker = Object.assign(new EventEmitter(), {
      killed: false, send: vi.fn(), kill: vi.fn(), pid: 0, stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const ds = {
      larkAppId: app,
      chatId: 'oc_agy_fold',
      scope: 'thread',
      workerPort: 9999,
      worker,
      workerGeneration: 1,
      session,
      initConfig: { cliId: 'antigravity' },
      turnTerminalCarriers: new Map([
        ['om_host_fold', { messageId: 'om_host_final_card', kind: 'standard_reply_card', responseKind: 'final' }],
      ]),
    } as unknown as DaemonSession;
    __testOnly_setupWorkerHandlers(ds, worker as any, undefined, 1);

    const daemonReceive = async (msg: WorkerToDaemon) => {
      for (const listener of worker.listeners('message')) await listener(msg);
    };
    await daemonReceive({
      type: 'turn_terminal',
      sessionId: session.sessionId,
      turnId: 'om_host_fold',
      status: 'completed',
      ...(hostTerminal.mergedTurnMeta ?? {}),
    } as WorkerToDaemon);
    await daemonReceive({
      type: 'turn_terminal',
      sessionId: session.sessionId,
      turnId: 'om_member_fold',
      status: 'completed',
      ...(memberTerminal.mergedTurnMeta ?? {}),
    } as WorkerToDaemon);

    // Wait one tick for async reply-card retirement/settlement.
    await new Promise(resolve => setTimeout(resolve, 20));
    // Member must NOT be downgraded to failed or post a standalone unanswered/failure card.
    const memberPosts = postedReplies.filter(p => p.turnId === 'om_member_fold');
    expect(memberPosts).toEqual([]);
  });

  it('F2: treats same-route Router proposals (trg_ with replySourceMessageId) and native om_ symmetrically as host or member while keeping durable/silent hosts fail-closed', () => {
    // 1. Loud Router proposal host (`trg_proposal_host`, dispatchAttempt undefined, valid replySourceMessageId) absorbs native `om_member`.
    const routerHostRes = settlementHarness({
      hostTurnId: 'trg_proposal_host',
      memberTurnId: 'om_native_member',
      routes: {
        trg_proposal_host: { replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_router_host_src' },
        om_native_member: { replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_native_member' },
      },
      transcriptLines: [
        userRow(0, 'router host question'),
        userRow(1, 'native follow up'),
        plannerRow(2, 'Combined answer for router host and native member.'),
      ],
      hostFinalText: 'Combined answer for router host and native member.',
    });
    expect(routerHostRes.terminals).toEqual([
      { turnId: 'trg_proposal_host', status: 'completed', mergedTurnMeta: { absorbedTurnIds: ['om_native_member'] } },
      {
        turnId: 'om_native_member',
        status: 'completed',
        mergedTurnMeta: { absorbedIntoTurnId: 'trg_proposal_host', absorbedCoverage: 'host_execution' },
      },
    ]);
    expect(shouldFoldAbsorbedTurnReplyCard({
      turnId: 'om_native_member',
      absorbedIntoTurnId: 'trg_proposal_host',
      absorbedCoverage: 'host_execution',
      status: 'completed',
      scope: 'thread',
      privateReply: false,
      memberHasCrossChatOrigin: false,
      hasOwnFinal: false,
      requiresReplyUnanswered: false,
      sameDestination: true,
    })).toBe(true);

    // 2. Native `om_host` absorbs same-route Router proposal `trg_proposal_member` (dispatchAttempt undefined).
    const nativeHostRes = settlementHarness({
      hostTurnId: 'om_native_host',
      memberTurnId: 'trg_proposal_member',
      routes: {
        om_native_host: { replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_native_host' },
        trg_proposal_member: { replyRoute: 'thread:om_root', needsReply: true, replySourceMessageId: 'om_router_member_src' },
      },
      transcriptLines: [
        userRow(0, 'native host question'),
        userRow(1, 'router follow up'),
        plannerRow(2, 'Combined answer for native host and router member.'),
      ],
      hostFinalText: 'Combined answer for native host and router member.',
    });
    expect(nativeHostRes.terminals).toEqual([
      { turnId: 'om_native_host', status: 'completed', mergedTurnMeta: { absorbedTurnIds: ['trg_proposal_member'] } },
      {
        turnId: 'trg_proposal_member',
        status: 'completed',
        mergedTurnMeta: { absorbedIntoTurnId: 'om_native_host', absorbedCoverage: 'host_execution' },
      },
    ]);

    // 3. Single-turn model: coverage does not branch on host turn-id prefix or dispatchAttempt.
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_native_member',
      hostTurnId: 'trg_proposal_host',
      hostReplySourceMessageId: 'om_router_host_src',
      hasOwnFinal: false,
      hostHasExplicitFinal: false,
      settledByHostFinal: false,
    })).toBe('host_execution');
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_native_member',
      hostTurnId: 'trg_internal_no_source',
      hasOwnFinal: false,
      hostHasExplicitFinal: false,
      settledByHostFinal: false,
    })).toBe('host_execution');
    expect(resolveAbsorbedTurnCoverage({
      turnId: 'om_native_member',
      hostTurnId: 'trg_proposal_host',
      hostDispatchAttempt: 1,
      hostReplySourceMessageId: 'om_router_host_src',
      hasOwnFinal: false,
      hostHasExplicitFinal: false,
      settledByHostFinal: false,
    })).toBe('host_execution');
  });
});
