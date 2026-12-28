import type {
  CodexAppTurnInput,
  TaskContinuationDispatchMarker,
  TrustedCaller,
  VcMeetingImTurnOrigin,
} from '../types.js';
import { parseScheduledTurnId } from '../core/scheduled-turn-provenance.js';
import type { Session } from '../types.js';
import { sameTrustedPrincipal } from '../core/active-turn-authority.js';
import { isPersonActorTurnId } from '../core/workflow-event-turn.js';
import type { LinkRefMode } from '../services/link-ref-types.js';

export interface PendingCliInput {
  /** Original user-visible text only. Never reconstruct from the prompt. */
  displayText?: string;
  /** The worker's follow-up turn for an absorbed input that got no answer of
   *  its own (absorbed-reply-route.ts). It runs as its own turn, never steered
   *  into another one. */
  absorbedReplyFollowUp?: true;
  scheduledRun?: Session['scheduledRun'];
  chatPrompt?: true;
  plainTextPlacement?: import('../types.js').PlainTextPlacement;
  queueAfterActiveTurn?: true;
  /** Conditional group mode provenance. Unlike queueAfterActiveTurn, this is
   * re-evaluated against the active principal at the actual write edge and is
   * preserved by the unsent-input journal. */
  queueIfOtherSender?: true;
  /** Expected active host execution tuple captured when an append proposal was
   *  planned; verified again right before active-turn steer/write. */
  expectedHostExecution?: {
    sessionId?: string;
    workerGeneration?: number;
    turnId?: string;
    dispatchAttempt?: number;
  };
  /** Bot queue provenance. Followed replies still carry their own serial
   * constraint and remain excluded from isHeldBotInput. */
  foreignBotInput?: true;
  /** Set by the daemon only for a foreign bot's message that opened with
   *  `@steer`, so the bot→bot Queue rule let it into the running turn: like a
   *  human's follow-up it may pass held bot inputs (promoteInteractiveInputPastSchedules). */
  steeredBotInput?: true;
  content: string;
  /** Refreshed catalog parked for the TraeX RPC write edge; folded into
   *  `content` if the item is written through a plain-text transport instead. */
  traexSkillCatalog?: string;
  traexSkillCatalogDigest?: string;
  /** Fingerprint of the plugin Skill catalog embedded inside this opening
   *  prompt; promoted to deliveredPluginSkillCatalogFingerprint only after
   *  this item crosses the CLI submission boundary without failing. */
  skillCatalogFingerprint?: string;
  /** The real user turn represented by `content` when delivery uses a short
   * adapter command. Transcript bridges fingerprint this value, while the PTY
   * receives `content`. */
  logicalContent?: string;
  turnId?: string;
  /** Original logical turn ID preserved across Antigravity Eligibility Check
   *  recovery retries so per-turn restart caps hold across fresh turn IDs. */
  eligibilityRecoveryOriginTurnId?: string;
  structuredSourceTurnIds?: string[];
  /** Original payload and provenance of each member of an ordinary batch. */
  mergedInputs?: Array<{ content: string; turnId?: string; displayText?: string }>;
  replyTurnId?: string;
  dispatchAttempt?: number;
  /** This item belongs to the durable-primary Lark Inbox commit protocol. */
  durablePrimaryInbox?: true;
  /** Admission-frozen mode for the exact queued turn. */
  linkRefMode?: Exclude<LinkRefMode, 'disabled'>;
  /** Open id of the human whose turn this is. The worker publishes it beside
   *  the live-turn marker so the identity wrapper can keep a same-principal
   *  credential across consecutive turns. */
  turnCallerOpenId?: string;
  codexAppDispatchId?: string;
  /** Explicit positive steer authorization copied from the daemon ledger entry
   * (plain-human-interactive turns only). Missing/false ⇒ forced serial. */
  codexAppSteerable?: true;
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  /** Explicit Remote Runner in-turn steer authorization. */
  activeTurnSteer?: true;
  /** With `activeTurnSteer`: open_id of whoever actually sent the steer. */
  steerSenderOpenId?: string;
  queuedActivationToken?: string;
  vcMeetingImTurnOrigin?: VcMeetingImTurnOrigin;
  trustedCaller?: TrustedCaller;
  /** Stable authenticated controller of the surrounding session/task. */
  trustedController?: TrustedCaller;
  codexAppInput?: CodexAppTurnInput;
  localImages?: string[];
  /** Codex opening: the hook envelope holding the session's fixed declarations,
   *  kept from the first time this item was typed. If that CLI dies after its hook
   *  claimed them, `content` alone would start the replacement without any. */
  sessionRulesEnvelope?: string;
  /** Best-effort CLI-native title to apply after this exact user input has
   * reached the CLI. Used by terminal Codex-family CLIs so their resume picker
   * does not fall back to Botmux's injected routing envelope. */
  nativeSessionTitle?: string;
  /** Source text for Codex App semantic title generation. Plain TUI adapters
   * keep only nativeSessionTitle and ignore this prompt. */
  nativeSessionTitlePrompt?: string;
  /**
   * mojo only: the credential snapshot that arrived WITH this turn.
   *
   * Carried on the queue item rather than applied at IPC-receive time because the
   * two are not simultaneous — a turn can sit queued while later messages arrive.
   * Applying on receipt made two queued credential turns collapse: queueing B then
   * C executed as A → C → C instead of A → B → C, because both patches landed
   * before either turn ran.
   */
  mojoLivePatch?: import('../adapters/backend/mojo-types.js').MojoLivePatch;
  /** Per-item at-most-once marker: an input carrying this must NEVER be replayed
   *  onto an auto-restarted CLI — excluded from both the pendingMessages drain and
   *  the InflightInputTracker carry-over (codex #776 round-7 finding #1). Set on
   *  the KEYED idempotency-lease init prompt (from init.atMostOnce); scoped
   *  per-item so a later PLAIN follow-up turn folded into the same http_async_
   *  session is NOT dropped (codex #776 round-8). The worker's CLI-exit carry
   *  predicate and pending-drop both honor it. */
  noReplay?: boolean;
  /** Worker-authored continuation after a TraeX capacity model switch. It keeps
   * the original turn id for reply attribution but is never merged with a
   * later user input. */
  traexAutoModelRecovery?: true;
  /** The exact unwritten at-most-once head is committed to survive the planned
   * in-worker TraeX catalog model-switch restart (preservePending) so it is
   * submitted once on the replacement process. A crash/non-intentional backend
   * exit still drops it; the marker only relaxes the drop under intentional
   * restart. Set on the specific item, never on the whole queue. */
  traexSwitchPreserveUnwritten?: true;
  /** Captured before teardown; only the host can authorize its new runtime. */
  traexAutoModelContinuation?: import('../services/session-contract.js').RuntimeExecutionContinuation;
  traexAutoModelContinuationDeadlineAt?: number;
  /** This still-queued independent turn has completed its read-only TraeX load
   * admission. It survives an intentional exact-resume model restart so the
   * original prompt is submitted once without repeating the preflight. */
  traexAutoModelPreflightDone?: true;
  taskContinuation?: TaskContinuationDispatchMarker;
  /** `content` as it was before a restart note was put in front of it (see
   *  services/restart-interruption.ts). Lets a replay of this input after a
   *  second restart carry only the newest note. */
  restartNoteOriginalContent?: string;
  /** The restart note this input carries in front of its content, or, with
   *  `restartNoteOnly`, is. A Claude quota grant moves it onto the granted
   *  input when that input overtakes this one. */
  restartNote?: string;
  restartNoteOnly?: true;
  /** Epoch ms when this queued entry first entered the queue. Preserved across
   *  coalescing (earliest timestamp wins), requeue, promotion, and unsent-input
   *  persistence. */
  enqueuedAt?: number;
  /** Internal unsent-journal lineage and first-save age. The journal stores these
   *  in aligned file metadata rather than as user-input content; queue transforms
   *  preserve them so repeated handoffs cannot renew an expired input. */
  unsentInputRecovery?: { ids: string[]; savedAtMs: number };
}

export function isValidEnqueuedAt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Stamp `enqueuedAt` on a queued entry if it does not already carry a valid
 *  enqueue timestamp, preserving both object identity and any earlier stamp. */
export function ensurePendingCliInputEnqueuedAt<T extends { enqueuedAt?: number }>(
  item: T,
  nowMs: number = Date.now(),
): T {
  if (!isValidEnqueuedAt(item.enqueuedAt) && isValidEnqueuedAt(nowMs)) {
    item.enqueuedAt = nowMs;
  }
  return item;
}

/** Summarize pending queued entries by entry count (not raw coalesced message
 *  count) and the earliest valid `enqueuedAt` across all entries (`null` when
 *  empty or no entry carries a valid timestamp). */
export function summarizePendingCliInputQueue(
  entries: ReadonlyArray<{ enqueuedAt?: number }>,
): { pendingCount: number; oldestEnqueuedAt: number | null } {
  let oldestEnqueuedAt: number | null = null;
  for (const entry of entries) {
    if (!isValidEnqueuedAt(entry.enqueuedAt)) continue;
    if (oldestEnqueuedAt === null || entry.enqueuedAt < oldestEnqueuedAt) {
      oldestEnqueuedAt = entry.enqueuedAt;
    }
  }
  return {
    pendingCount: entries.length,
    oldestEnqueuedAt,
  };
}

/**
 * Run a synchronous CLI/backend reset without losing inputs that have not yet
 * been dequeued for a PTY write. The reset path intentionally clears the live
 * queue; restoring the snapshot afterwards keeps those messages distinct from
 * InflightInputTracker carry-over, which spawnCli prepends ahead of them.
 */
export function resetPreservingPendingCliInputs(
  pending: PendingCliInput[],
  reset: () => void,
): void {
  const queued = pending.splice(0);
  try {
    reset();
  } finally {
    pending.unshift(...queued);
  }
}

/**
 * A natural managed-CLI exit transfers every durable receipt owned by that
 * worker generation back to the daemon/hub replay loop. Remove those definitely
 * unwritten queued copies before the same Node worker auto-restarts, otherwise
 * attempt N can survive locally while the hub dispatches N+1. An intentional
 * in-worker restart emits no generation-exit reconciliation, so it preserves
 * the complete queue instead.
 */
export function handoffQueuedDurableInputsOnBackendExit(
  pending: PendingCliInput[],
  opts: { intentionalRestart: boolean },
): PendingCliInput[] {
  if (opts.intentionalRestart) return [];

  const handedOff: PendingCliInput[] = [];
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const item = pending[index]!;
    if (item.dispatchAttempt === undefined) continue;
    pending.splice(index, 1);
    handedOff.unshift(item);
  }
  return handedOff;
}

/** Remove only at-most-once inputs whose backend generation ended. Ordinary
 * inputs keep their existing queue ownership. Under an intentional restart,
 * TraeX recovery items and the exact unwritten head of a planned catalog model
 * switch (`traexSwitchPreserveUnwritten`) are preserved; a crash exit drops
 * every at-most-once item. Returning the exact removed items lets probes prove
 * that a deferred precheck cannot recreate them after the daemon terminalizes
 * them. */
export function dropNoReplayPendingInputsOnBackendExit(
  pending: PendingCliInput[],
  opts: { intentionalRestart: boolean },
): PendingCliInput[] {
  const dropped: PendingCliInput[] = [];
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const item = pending[index]!;
    if (item.noReplay !== true) continue;
    if (opts.intentionalRestart
      && (item.traexAutoModelRecovery || item.traexSwitchPreserveUnwritten)) continue;
    dropped.unshift(item);
    pending.splice(index, 1);
  }
  return dropped;
}

/** Serial admission is explicit. Caller provenance remains available for
 * per-user authorization, but does not change session scheduling. */
export function inputForcesSerialTurn(
  input: {
    queueAfterActiveTurn?: true;
    trustedCaller?: Pick<TrustedCaller, 'taskContinuation'>;
  },
  _activeCaller?: Pick<TrustedCaller, 'taskContinuation' | 'source'>,
): boolean {
  return input.queueAfterActiveTurn === true;
}

export function shouldDeferScheduledInitialPrompt(opts: { turnId?: string; adoptMode?: boolean }): boolean {
  return !opts.adoptMode && !!(opts.turnId && parseScheduledTurnId(opts.turnId));
}

/** Parsing legacy ids permits queue cleanup only; host admission still authenticates every write. */
export function automaticScheduledInputTask(item: PendingCliInput): string | undefined {
  const taskId = item.turnId ? parseScheduledTurnId(item.turnId) : null;
  if (!taskId || item.dispatchAttempt !== undefined || item.durablePrimaryInbox
    || item.noReplay || item.taskContinuation || item.traexAutoModelRecovery
    || item.traexAutoModelContinuation || item.queuedActivationToken
    || item.vcMeetingImTurnOrigin || item.trustedCaller?.source === 'failed_turn_recovery') return undefined;
  if (item.scheduledRun?.recoveryOfTurnId) return undefined;
  if (item.scheduledRun) return item.scheduledRun.trigger === 'scheduler'
    && item.scheduledRun.taskId === taskId && item.scheduledRun.turnId === item.turnId ? taskId : undefined;
  return item.queueAfterActiveTurn ? taskId : undefined;
}

export function scheduledRecoveryInputTask(item: PendingCliInput): string | undefined {
  const taskId = item.turnId ? parseScheduledTurnId(item.turnId) : null;
  const run = item.scheduledRun;
  if (!taskId || !run?.recoveryOfTurnId || run.taskId !== taskId || run.turnId !== item.turnId
    || parseScheduledTurnId(run.recoveryOfTurnId) !== taskId) return undefined;
  return taskId;
}

export function coalesceAutomaticScheduledInputs(pending: PendingCliInput[]): PendingCliInput[] {
  // Single-turn model: preserve FIFO order by keeping the FIRST admitted copy
  // per (taskId, run/turnId, attempt) and merging recovery credentials from any
  // duplicate copies onto that retained entry.
  const keptByRunKey = new Map<string, PendingCliInput>();
  const dropped: PendingCliInput[] = [];
  for (let index = 0; index < pending.length; index++) {
    const item = pending[index]!;
    const taskId = automaticScheduledInputTask(item);
    if (!taskId) continue;
    const runKey = `${taskId}\0${item.scheduledRun?.runId ?? item.turnId ?? ''}\0${item.dispatchAttempt ?? ''}`;
    const kept = keptByRunKey.get(runKey);
    if (!kept) {
      keptByRunKey.set(runKey, item);
      continue;
    }
    if (item.unsentInputRecovery) {
      const prior = kept.unsentInputRecovery;
      kept.unsentInputRecovery = {
        ids: [...new Set([...(prior?.ids ?? []), ...item.unsentInputRecovery.ids])],
        savedAtMs: prior ? Math.min(prior.savedAtMs, item.unsentInputRecovery.savedAtMs) : item.unsentInputRecovery.savedAtMs,
      };
    }
    dropped.push(...pending.splice(index, 1));
    index--;
  }
  return dropped;
}

export function isDecisionBoardTurnId(turnId: string | undefined | null): boolean {
  return typeof turnId === 'string' && turnId.startsWith('board:');
}

export interface PendingInputTypeAheadContext {
  cliId?: string;
  runnerFramedInput?: boolean;
  activeTurnId?: string;
}

/** Antigravity PTY transcripts omit native per-turn user IDs, so typing a
 *  Decision Board turn ahead into an active IM turn (or vice versa) evicts the
 *  predecessor via HOL drop / synthetic turn_aborted across distinct destinations.
 *  Keep `board:*` turns serialized at real prompt boundaries on Antigravity PTY. */
export function antigravityPtyBoardTurnBlocksTypeAhead(
  context: PendingInputTypeAheadContext | undefined,
  candidateTurnId: string | undefined,
): boolean {
  if (context?.cliId !== 'antigravity' || context.runnerFramedInput === true) return false;
  if (context.activeTurnId !== undefined && candidateTurnId !== undefined && context.activeTurnId === candidateTurnId) {
    return false;
  }
  return isDecisionBoardTurnId(candidateTurnId) || isDecisionBoardTurnId(context.activeTurnId);
}
/** For the queue only: provenance is not a different sender. Never replace
 * the actual caller used by credential consumers or the schedule write gate. */
export function sameScheduleSender(a?: TrustedCaller, b?: TrustedCaller): boolean {
  const scheduled = a?.source === 'schedule_creator' ? a : b;
  const interactive = scheduled === a ? b : a;
  if (scheduled?.source !== 'schedule_creator' || !interactive || interactive.source
    || scheduled.taskContinuation || interactive.taskContinuation
    || !scheduled.requestLarkAppId || !scheduled.requestUserOpenId
    || scheduled.requestUserOpenId !== interactive.requestUserOpenId) return false;

  // Compare the admitted run-as identity without its task envelope. Keep the
  // app-scoped open ID match above even when both callers also have union IDs.
  const { source, taskId, ...runAs } = scheduled;
  return sameTrustedPrincipal(runAs, interactive);
}

export function mergeQueuedCliInput(
  pending: PendingCliInput[],
  next: PendingCliInput,
  opts?: { pluginsActive?: boolean },
): boolean {
  if (opts?.pluginsActive) return false;
  const tail = pending[pending.length - 1];
  if (!tail) return false;
  // A durable delivery is an immutable envelope. Neither a later IM message
  // nor another delivery may be concatenated into it (and a durable `next`
  // must likewise start its own turn). Structured Codex App turns also carry
  // per-message attribution/context, so concatenating only their visible text
  // would drop or mis-attach the sidecar.
  if (automaticScheduledInputTask(tail) || automaticScheduledInputTask(next)
    || isDecisionBoardTurnId(tail.turnId) || isDecisionBoardTurnId(next.turnId)
    || tail.queueAfterActiveTurn || next.queueAfterActiveTurn
    // A conditional marker belongs to one logical envelope. Mixed coalescing
    // would either drop that constraint or apply it to a message that never had it.
    || (!!tail.queueIfOtherSender !== !!next.queueIfOtherSender)
    || tail.dispatchAttempt !== undefined || next.dispatchAttempt !== undefined
    || tail.codexAppDispatchId || next.codexAppDispatchId
    || tail.traexAutoModelRecovery || next.traexAutoModelRecovery
    || tail.queuedActivationToken || next.queuedActivationToken
    || tail.vcMeetingImTurnOrigin || next.vcMeetingImTurnOrigin
    || tail.codexAppInput || next.codexAppInput
    || tail.localImages?.length || next.localImages?.length
    || tail.nativeSessionTitle || next.nativeSessionTitle
    || tail.nativeSessionTitlePrompt || next.nativeSessionTitlePrompt
    || tail.logicalContent || next.logicalContent) return false;
  // Caller attribution is part of the logical envelope. Older code merged two
  // queued messages and kept only the later turnId while silently retaining no
  // trustworthy sender boundary. New Lark turns carry trustedCaller; unknown
  // legacy callers fail closed and stay as separate turns.
  // A real run still needs its own write-time admission. Only a pre-admitted
  // continuation can be folded by this legacy (no per-member callback) path.
  if (!sameTrustedPrincipal(tail.trustedCaller, next.trustedCaller)) {
    if (!sameScheduleSender(tail.trustedCaller, next.trustedCaller)
      || tail.scheduledRun || next.scheduledRun || (tail.turnId && parseScheduledTurnId(tail.turnId))
      || (next.turnId && parseScheduledTurnId(next.turnId))) return false;
  }
  if (tail.chatPrompt !== next.chatPrompt
    || tail.content.trimStart().startsWith('/') || next.content.trimStart().startsWith('/')) return false;
  replaceQueuedCliInputMembers(tail, [
    ...(tail.mergedInputs ?? [{ content: tail.content, turnId: tail.turnId, ...(tail.displayText ? { displayText: tail.displayText } : {}) }]),
    ...(next.mergedInputs ?? [{ content: next.content, turnId: next.turnId, ...(next.displayText ? { displayText: next.displayText } : {}) }]),
  ]);
  const tailEnqueuedAt = isValidEnqueuedAt(tail.enqueuedAt) ? tail.enqueuedAt : undefined;
  const nextEnqueuedAt = isValidEnqueuedAt(next.enqueuedAt) ? next.enqueuedAt : undefined;
  if (nextEnqueuedAt !== undefined) {
    tail.enqueuedAt = Math.min(tailEnqueuedAt ?? nextEnqueuedAt, nextEnqueuedAt);
  }
  const recoveries = [tail.unsentInputRecovery, next.unsentInputRecovery]
    .filter((recovery): recovery is NonNullable<PendingCliInput['unsentInputRecovery']> => !!recovery);
  if (recoveries.length > 0) {
    tail.unsentInputRecovery = {
      ids: [...new Set(recoveries.flatMap(recovery => recovery.ids))],
      savedAtMs: Math.min(...recoveries.map(recovery => recovery.savedAtMs)),
    };
  }
  return true;
}

export function replaceQueuedCliInputMembers(item: PendingCliInput, members: NonNullable<PendingCliInput['mergedInputs']>): void {
  const turnIds = members.flatMap(member => member.turnId ?? []);
  item.mergedInputs = members.length > 1 ? members : undefined;
  item.content = members.map(member => member.content).join('\n\n');
  const displayTexts = members.map(member => member.displayText).filter(Boolean);
  item.displayText = displayTexts.length > 0 ? displayTexts.join('\n\n') : undefined;
  item.turnId = turnIds.slice().reverse().find(isPersonActorTurnId) ?? turnIds.at(-1);
  item.structuredSourceTurnIds = members.length > 1 ? turnIds : undefined;
}

/** Durable delivery and ordinary IM turns share one CLI but must not steer
 *  into each other. Adapter type-ahead remains available only while neither
 *  the active turn nor the next queued input is a durable attempt. Direct RPC
 *  is also forced serial while its current native turn is unresolved: unlike
 *  Codex App's runner, that engine has no turn/steer grouping contract, so a
 *  second turn/start against the busy thread would have an ambiguous outcome. */
export function pendingInputAllowsTypeAhead(
  adapterSupportsTypeAhead: boolean,
  durableTurnInFlight: boolean,
  next: PendingCliInput | undefined,
  directRpcTurnInFlight = false,
  context?: PendingInputTypeAheadContext,
): boolean {
  return adapterSupportsTypeAhead
    && !durableTurnInFlight
    && !directRpcTurnInFlight
    && next?.dispatchAttempt === undefined
    && !next?.vcMeetingImTurnOrigin
    // Adopt init can reserve this same logical turn before the external pane
    // is idle, so authority matching cannot authorize busy type-ahead.
    && !inputForcesSerialTurn(next ?? {})
    && !antigravityPtyBoardTurnBlocksTypeAhead(context, next?.turnId);
}

/** Args-baked first prompts bypass `flushPending`, which is where durable HOL
 * ownership is normally established. Route a durable cold-start prompt through
 * the regular queue instead so `durableTurnInFlight` is set before any later IM
 * input can type-ahead/steer into it. Ordinary first prompts keep the adapter's
 * launch-argument path; adopt observes an already-running process. */
export function shouldDeferArgsBakedDurablePrompt(opts: {
  passesInitialPromptViaArgs: boolean;
  durableInitialPromptViaArgs?: boolean;
  adoptMode: boolean;
  dispatchAttempt?: number;
  queuedActivationToken?: string;
}): boolean {
  return opts.passesInitialPromptViaArgs
    && !opts.durableInitialPromptViaArgs
    && !opts.adoptMode
    && (opts.dispatchAttempt !== undefined || !!opts.queuedActivationToken);
}

/** For adapters that normally bake the first prompt into args, route prompts
 *  past the adapter's declared byte budget through the regular input queue.
 *  The budget dates from the old inline tmux launch, whose command string tmux
 *  rejected past ~16 KiB; panes now read the full launch argv from a private
 *  pane-launch file (backend/pane-launch.ts), so the budget is retained only to
 *  keep the args-baked vs queued split unchanged. The comparison is strictly
 *  `>` so a prompt exactly at the adapter's declared budget keeps legacy
 *  args-baked behavior. */
export function shouldDeferInitialPromptForArgLimit(opts: {
  passesInitialPromptViaArgs: boolean;
  prompt?: string;
  maxInitialPromptArgBytes?: number;
}): boolean {
  if (!opts.passesInitialPromptViaArgs) return false;
  if (!opts.prompt) return false;
  const limit = opts.maxInitialPromptArgBytes;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) return false;
  return Buffer.byteLength(opts.prompt, 'utf8') > limit;
}

/** Resolve the physical first-prompt transport after worker defer policy is
 * known. Non-argv adapters always deliver through the post-start queue rather
 * than argv. A transformed argv prompt can provide a short deferred command
 * while retaining the original text for bridge attribution. Legacy callers
 * that omit `passesInitialPromptViaArgs` keep the historical argv-unless-defer
 * behavior. */
export function resolveInitialPromptDelivery(opts: {
  originalPrompt?: string;
  preparedArg?: string;
  preparedDeferredContent?: string;
  defer: boolean;
  willReattachPersistent?: boolean;
  passesInitialPromptViaArgs?: boolean;
}): {
  argvPrompt?: string;
  queuedContent?: string;
  logicalContent?: string;
} {
  if (!opts.originalPrompt) return {};
  if (!opts.defer && opts.passesInitialPromptViaArgs !== false) {
    return { argvPrompt: opts.preparedArg ?? opts.originalPrompt };
  }
  const queuedContent = opts.willReattachPersistent
    ? opts.originalPrompt
    : (opts.preparedDeferredContent ?? opts.originalPrompt);
  return {
    queuedContent,
    ...(queuedContent !== opts.originalPrompt
      ? { logicalContent: opts.originalPrompt }
      : {}),
  };
}

/** Explicit opening-prompt outcome exported by spawnCli so the init handler
 * never relies on implicit in-place mutation of the original `msg` object. */
export interface SpawnEffectiveInitialPrompt<TCodexAppInput = unknown> {
  effectiveInitialPrompt: string;
  effectivePromptCodexAppInput?: TCodexAppInput;
  effectiveInitialSkillCatalogFingerprint?: string;
  effectiveInitialWikiIndexFingerprint?: string;
}

/** Resolve the authoritative opening-turn prompt, structured input, and
 * embedded skill-catalog/wiki-index fingerprints consumed by the worker `init`
 * handler after `spawnCli` completes. Prefers the explicit `spawnCli` return
 * value, then the module-level last-spawn state, falling back to the incoming
 * `init` payload only when neither was produced (e.g. legacy test stubs). */
export function resolveInitEffectivePrompt<TCodexAppInput = unknown>(opts: {
  spawnResult?: SpawnEffectiveInitialPrompt<TCodexAppInput>;
  lastSpawnEffectiveInitialPrompt?: string;
  lastSpawnEffectivePromptCodexAppInput?: TCodexAppInput;
  lastSpawnInitialSkillCatalogFingerprint?: string;
  lastSpawnInitialWikiIndexFingerprint?: string;
  fallbackPrompt: string;
  fallbackPromptCodexAppInput?: TCodexAppInput;
  fallbackPendingSkillCatalogFingerprint?: string;
  fallbackPendingWikiIndexFingerprint?: string;
}): SpawnEffectiveInitialPrompt<TCodexAppInput> {
  if (opts.spawnResult) {
    return {
      effectiveInitialPrompt: opts.spawnResult.effectiveInitialPrompt,
      effectivePromptCodexAppInput: opts.spawnResult.effectivePromptCodexAppInput,
      effectiveInitialSkillCatalogFingerprint: opts.spawnResult.effectiveInitialSkillCatalogFingerprint,
      effectiveInitialWikiIndexFingerprint: opts.spawnResult.effectiveInitialWikiIndexFingerprint,
    };
  }
  return {
    effectiveInitialPrompt: opts.lastSpawnEffectiveInitialPrompt ?? opts.fallbackPrompt,
    effectivePromptCodexAppInput: opts.lastSpawnEffectivePromptCodexAppInput ?? opts.fallbackPromptCodexAppInput,
    effectiveInitialSkillCatalogFingerprint: opts.lastSpawnInitialSkillCatalogFingerprint
      ?? opts.fallbackPendingSkillCatalogFingerprint,
    effectiveInitialWikiIndexFingerprint: opts.lastSpawnInitialWikiIndexFingerprint
      ?? opts.fallbackPendingWikiIndexFingerprint,
  };
}

/**
 * Whether this spawn baked a non-empty first prompt into argv (not the write
 * queue). Shared base for both Grok pre-exec busy arming and the card-off
 * "seed working before first idle" path for quiescence argv adapters.
 *
 * Riff has passesInitialPromptViaArgs=false → false (queue-after-spawn).
 */
export function shouldTrackArgvBakedFirstPrompt(opts: {
  passesInitialPromptViaArgs: boolean;
  preparedInitialPrompt?: string | null;
  queuedInitialPrompt?: string | null;
}): boolean {
  if (!opts.passesInitialPromptViaArgs) return false;
  if (!opts.preparedInitialPrompt?.trim()) return false;
  if (opts.queuedInitialPrompt) return false;
  return true;
}

/**
 * Whether markPromptReady must treat the first post-spawn ready as
 * "pre-execution working" (report working, keep busy) rather than true
 * end-of-turn idle.
 *
 * Strict conditions:
 *  - adapter actually bakes the first prompt into argv (`passesInitialPromptViaArgs`)
 *  - an argv prompt exists and was NOT deferred to the write queue
 *  - turn terminal is authoritative (`reliableTurnTerminal`), meaning turn
 *    completion is signaled independently (e.g. structured updates.jsonl)
 *    rather than by quiescence / initial ready edge.
 *
 * Riff (and any queue-after-spawn adapter) has passesInitialPromptViaArgs=false
 * — must return false, or the first markPromptReady would clear isPromptReady
 * and leave the post-spawn queue flush never firing.
 * Pi/MTR/OpenCode pass prompt via argv but use quiescence as the sole
 * idle signal — first ready IS completion; must return false or they stick
 * (use {@link shouldTrackArgvBakedFirstPrompt} + seed working→idle instead).
 *
 * Grok passes prompt via argv and provides an authoritative turn terminal
 * via updates.jsonl (`reliableTurnTerminal`), so its first ready (when the
 * composer/TUI mounts) is pre-execution / in-flight (not completion) and must
 * arm busy to avoid a false working→idle transition before updates.jsonl completes.
 */
export function shouldArmSpawnArgvInitialPromptBusy(opts: {
  passesInitialPromptViaArgs: boolean;
  preparedInitialPrompt?: string | null;
  queuedInitialPrompt?: string | null;
  reliableTurnTerminal: boolean;
}): boolean {
  if (!shouldTrackArgvBakedFirstPrompt(opts)) return false;
  if (!opts.reliableTurnTerminal) return false;
  return true;
}

/** Stop this batch when back-to-back writes are disabled or either side of the
 *  queue boundary is durable. A message can arrive while writeInput is awaiting
 *  its receipt; `isFlushing` admits it to the queue so the active drain can see
 *  it, but an opted-in adapter must leave it there until the next real idle
 *  edge. */
export function shouldStopPendingBatch(
  written: PendingCliInput,
  next: PendingCliInput | undefined,
  allowBackToBackWrites = true,
  context?: Pick<PendingInputTypeAheadContext, 'cliId' | 'runnerFramedInput'>,
): boolean {
  const antigravityBoardBoundary = context?.cliId === 'antigravity'
    && context.runnerFramedInput !== true
    && written.turnId !== next?.turnId
    && (isDecisionBoardTurnId(written.turnId) || isDecisionBoardTurnId(next?.turnId));
  return !allowBackToBackWrites
    || antigravityBoardBoundary
    || written.dispatchAttempt !== undefined
    || next?.dispatchAttempt !== undefined
    || !!written.queuedActivationToken
    || !!next?.queuedActivationToken
    || !!written.vcMeetingImTurnOrigin
    || !!next?.vcMeetingImTurnOrigin
    || inputForcesSerialTurn(next ?? {});
}

/** A durable attempt is a hard head-of-line barrier even if screen detection
 * says the CLI looks idle. Only its exact terminal may release the queue,
 * unless the head item is an explicitly authorized active-turn steer. */
export function pendingInputMayFlush(
  durableTurnInFlight: boolean,
  nextItem?: Pick<PendingCliInput, 'activeTurnSteer'>,
): boolean {
  return !durableTurnInFlight || nextItem?.activeTurnSteer === true;
}

export function terminalReleasesDurableTurn(
  current: { turnId?: string; dispatchAttempt?: number },
  terminal: { turnId: string; dispatchAttempt?: number },
): boolean {
  return terminal.dispatchAttempt !== undefined
    && current.turnId === terminal.turnId
    && current.dispatchAttempt === terminal.dispatchAttempt;
}

/** Compatibility predicate for persisted `foreignBotInput` journal entries.
 *  Single-turn model: legacy `foreignBotInput` markers never bypass explicit
 *  serial (`queueAfterActiveTurn`) rules or create a separate queue lane. */
export function isHeldBotInput(_item: PendingCliInput): boolean {
  return false;
}

/** A schedule run (automatic, manual or legacy ownerless) queued behind the
 *  active turn. Runs with a delivery owner of their own (durable attempt,
 *  continuation, activation, meeting, Codex App, at-most-once, failed-turn
 *  recovery) are not included and keep their own rules. A schedule's recovery
 *  run keeps the schedule creator as its caller; its run marker names the
 *  turn it recovers. */
export function isQueuedScheduleRun(item: PendingCliInput): boolean {
  return item.queueAfterActiveTurn === true
    && !!item.turnId && parseScheduledTurnId(item.turnId) !== null
    && !item.scheduledRun?.recoveryOfTurnId
    && (item.trustedCaller === undefined || item.trustedCaller.source === 'schedule_creator')
    && item.dispatchAttempt === undefined
    && !item.durablePrimaryInbox && !item.codexAppDispatchId && !item.codexAppInput
    && !item.queuedActivationToken && !item.vcMeetingImTurnOrigin
    && !item.taskContinuation && !item.trustedCaller?.taskContinuation
    && !item.noReplay && !item.traexAutoModelRecovery && !item.traexAutoModelContinuation;
}

/** Queued inputs that wait for the CLI's VISIBLE turn, not for the CLI to go
 *  fully idle: a held bot→bot input and a queued schedule run. Once the main
 *  turn has closed and only background work keeps the CLI busy (Claude Code
 *  reports OSC 7501 `working` while a background Bash / Agent / Monitor runs,
 *  for hours if the task is a long wait), a write starts a turn of its own —
 *  exactly what an ordinary message gets. A schedule that waited for full
 *  idle instead never ran, and every input queued behind it but not allowed
 *  to pass it (a callerless dispatch report, and a human behind that) waited
 *  with it. Group serial inputs and workflow handoffs keep the prompt-ready
 *  wait. */
export function waitsForVisibleTurnOnly(item: PendingCliInput): boolean {
  return isHeldBotInput(item) || isQueuedScheduleRun(item);
}

/** The other type-ahead gates still apply at that boundary. */
export function visibleTurnInputAllowsTypeAhead(
  adapterSupportsTypeAhead: boolean,
  durableTurnInFlight: boolean,
  next: PendingCliInput | undefined,
  directRpcTurnInFlight: boolean,
  visibleTurnClosed: boolean,
): boolean {
  return visibleTurnClosed
    && adapterSupportsTypeAhead
    && !durableTurnInFlight
    && !directRpcTurnInFlight
    && !!next && waitsForVisibleTurnOnly(next);
}
