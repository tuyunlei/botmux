/**
 * Unified turn-origin gate and stable-window deduplication for auxiliary
 * user-visible notices (quota/rate-limit alerts, 90s startup-timeout warnings,
 * backend-outage status cards, restart-interruption notices, and generic
 * un-kinded `user_notify` messages).
 *
 * Fail-closed contract: only turns backed by a real human IM message, an
 * explicit `owner_actor` request, or an explicitly public (`silent === false`)
 * scheduled run may post into the business chat. Internal triggers (bridge
 * relays, observers, silent schedules, router plugin events) and unknown
 * origins remain silent in chat while still logging and feeding dashboard hooks.
 */
import type { DaemonSession } from './types.js';
import type { CliUsageLimitState } from '../utils/cli-usage-limit.js';
import { cliUsageLimitEpisodeKey } from '../utils/cli-usage-limit.js';
import { isDutyOwnerTurn, isDutyTurn } from '../utils/duty-turn.js';
import { readSessionTurn, type SessionTurnInbound } from '../services/session-turns.js';
import { parseScheduledTurnId } from './scheduled-turn-provenance.js';
import { isSilentScheduledTurn } from './silent-schedule-turns.js';
import { isTriggerFailureSuppressed, isTriggerFinalSuppressed } from './trigger-final-suppression.js';
import { resolveTurnOrigin } from './turn-origin.js';

export const QUOTA_NOTIFY_RESET_BUCKET_MS = 5 * 60_000;
export const QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS = 5 * 60_000;
export const QUOTA_NOTIFY_RESET_WINDOW_TOLERANCE_MS = 5 * 60_000;
const MAX_QUOTA_LEDGER_ENTRIES = 1024;
const MAX_FIRST_PROMPT_TIMEOUT_KEYS = 128;

export interface AuxNoticeGateDecision {
  allowed: boolean;
  reason: string;
}

export interface AuxNoticeGateInput {
  ds: Pick<DaemonSession, 'activeInteractiveTurn' | 'silentScheduledTurns' | 'silentScheduledTurnMeta' | 'latestSilentScheduledTurn' | 'lastNonSilentTurnSeq' | 'turnOrderSeq' | 'lastScreenTurnId' | 'lastScreenTurnGeneration' | 'lastTurnTerminalTurnId' | 'lastTurnTerminalStatus' | 'terminalIdentityTurnIds' | 'workerGeneration' | 'currentTurnId' | 'directInputSubmissions' | 'suppressedTriggerFinalTurns' | 'suppressedFinalOutputTurns'> & {
    session: Pick<DaemonSession['session'], 'sessionId' | 'rootMessageId' | 'replyTargets' | 'ordinaryTurnRecovery' | 'failedTurnRecovery' | 'readonlyTaskContinuation' | 'scheduledRun' | 'scheduledRuns' | 'deferredScheduleRun' | 'suppressedTriggerFailureTurns'>;
  };
  turnId?: string;
  dataDir?: string;
  auxUiSuppressed?: boolean;
  readTurn?: (dataDir: string, sessionId: string, turnId: string) => { inbound: SessionTurnInbound[] } | undefined;
}

function classifyLogicalTurnOrigin(
  input: AuxNoticeGateInput,
  turnId: string,
  depth: number,
): AuxNoticeGateDecision {
  const { ds, dataDir, readTurn = readSessionTurn } = input;
  if (isDutyTurn(turnId) || isDutyOwnerTurn(turnId)) {
    return { allowed: false, reason: 'duty_turn' };
  }
  if (isSilentScheduledTurn(ds as DaemonSession, turnId)) {
    return { allowed: false, reason: 'silent_schedule' };
  }
  if (isTriggerFinalSuppressed(ds as DaemonSession, turnId) || isTriggerFailureSuppressed(ds as DaemonSession, turnId)) {
    return { allowed: false, reason: 'suppressed_trigger' };
  }
  const scheduleTaskId = parseScheduledTurnId(turnId);
  if (scheduleTaskId) {
    const run = ds.session.scheduledRuns?.[turnId]
      ?? (ds.session.scheduledRun?.turnId === turnId ? ds.session.scheduledRun : undefined);
    if (run?.silent === false) return { allowed: true, reason: 'public_schedule' };
    return { allowed: false, reason: 'silent_or_unmarked_schedule' };
  }

  // Consult the durable turn ledger BEFORE in-memory replyTargets so an
  // internal `via=trigger` turn carrying a topic root cannot impersonate a
  // human IM turn.
  if (dataDir) {
    let record: { inbound: SessionTurnInbound[] } | undefined;
    try {
      record = readTurn(dataDir, ds.session.sessionId, turnId);
    } catch {
      record = undefined;
    }
    if (record?.inbound.length) {
      if (record.inbound.some(m => m.via === 'lark' && m.sender?.type === 'user')) {
        return { allowed: true, reason: 'durable_human_im' };
      }
      if (record.inbound.some(m => m.via === 'owner_actor')
        && !record.inbound.some(m => m.via === 'trigger')) {
        return { allowed: true, reason: 'owner_actor' };
      }
      if (record.inbound.some(m => m.via === 'trigger')) {
        return { allowed: false, reason: 'internal_trigger' };
      }
      return { allowed: false, reason: 'non_human_inbound' };
    }
  }

  const facts = resolveTurnOrigin(ds as DaemonSession, turnId);
  switch (facts.origin) {
    case 'im':
      return { allowed: true, reason: 'human_im' };
    case 'dispatch':
      return { allowed: false, reason: 'internal_dispatch' };
    case 'trigger':
      return { allowed: false, reason: 'internal_trigger' };
    case 'schedule':
      return { allowed: false, reason: 'silent_or_unmarked_schedule' };
    case 'recovery': {
      if (depth >= 1) return { allowed: false, reason: 'internal_recovery' };
      const s = ds.session;
      const underlying = (s.failedTurnRecovery?.turnId === turnId ? s.failedTurnRecovery.originalTurnId : undefined)
        ?? (s.ordinaryTurnRecovery?.currentTurnId === turnId ? s.ordinaryTurnRecovery.logicalTurnId : undefined)
        ?? (s.readonlyTaskContinuation?.currentTurnId === turnId ? s.readonlyTaskContinuation.logicalTurnId : undefined);
      if (underlying && underlying !== turnId) {
        return classifyLogicalTurnOrigin(input, underlying, depth + 1);
      }
      return { allowed: false, reason: 'internal_recovery' };
    }
    default:
      return { allowed: false, reason: 'unknown_source' };
  }
}

/** Decide whether an auxiliary notice (quota alert, startup timeout, generic
 *  `user_notify`) may be posted into the session's business chat. */
export function decideAuxNoticeDelivery(input: AuxNoticeGateInput): AuxNoticeGateDecision {
  if (input.auxUiSuppressed) {
    return { allowed: false, reason: 'managed_aux_suppressed' };
  }
  const turnId = input.turnId?.trim();
  if (!turnId) {
    return { allowed: false, reason: 'unknown_source' };
  }
  return classifyLogicalTurnOrigin(input, turnId, 0);
}

function trustedNativeEpisodeKey(limit: CliUsageLimitState): string | undefined {
  const ep = cliUsageLimitEpisodeKey(limit);
  return ep && !ep.startsWith('usage:') && !ep.startsWith('rate:') ? ep : undefined;
}

/** Compute a stable per-session/account/quota-window notification dedup key.
 *  Never includes fluctuating relative countdown strings (`retryLabel`). */
export function stableQuotaNotificationKey(input: {
  sessionId: string;
  accountId?: string;
  limit: CliUsageLimitState;
  nowMs?: number;
}): string {
  const { sessionId, accountId, limit, nowMs = Date.now() } = input;
  const acct = accountId?.trim() || 'default';
  const ep = trustedNativeEpisodeKey(limit);
  if (ep) {
    return `${sessionId}|${acct}|${limit.kind}|ep:${ep}`;
  }
  if (Number.isFinite(limit.retryAtMs) && limit.retryAtMs > 0) {
    const bucket = Math.floor(limit.retryAtMs / QUOTA_NOTIFY_RESET_BUCKET_MS);
    return `${sessionId}|${acct}|${limit.kind}|reset:${bucket}`;
  }
  const cooldownBucket = Math.floor(nowMs / QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS);
  return `${sessionId}|${acct}|${limit.kind}|cooldown:${cooldownBucket}`;
}

interface QuotaNoticeEntry {
  scopeKey: string;
  stableKey: string;
  sessionId: string;
  accountId: string;
  episodeKey?: string;
  retryAtMs: number;
  notifiedAtMs: number;
  expiresAtMs: number;
}

export interface QuotaNoticeClaimResult {
  allowed: boolean;
  stableKey: string;
  reason?: 'duplicate_episode' | 'same_reset_window' | 'fallback_cooldown';
}

export interface QuotaNotificationLedger {
  claim(input: {
    sessionId: string;
    accountId?: string;
    limit: CliUsageLimitState;
    nowMs?: number;
  }): QuotaNoticeClaimResult;
  clearSession(sessionId: string, accountId?: string): void;
  reset(): void;
}

/** Bounded in-memory dedup ledger keyed by `(session, account, kind)` and
 *  stable reset window. Survives `resetUsageLimitForNewTurn` so consecutive
 *  turns during the same exhausted window do not spam the chat; cleared only
 *  on explicit recovery (`clearUsageLimitState`) or account switch. */
export function createQuotaNotificationLedger(): QuotaNotificationLedger {
  const entries = new Map<string, QuotaNoticeEntry>();

  const prune = (nowMs: number): void => {
    for (const [key, entry] of entries) {
      if (nowMs >= entry.expiresAtMs) entries.delete(key);
    }
    while (entries.size > MAX_QUOTA_LEDGER_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  return {
    claim({ sessionId, accountId, limit, nowMs = Date.now() }) {
      prune(nowMs);
      const acct = accountId?.trim() || 'default';
      const scopeKey = `${sessionId}|${acct}|${limit.kind}`;
      const incomingEpisodeKey = trustedNativeEpisodeKey(limit);
      const stableKey = stableQuotaNotificationKey({ sessionId, accountId: acct, limit, nowMs });

      const exact = entries.get(stableKey);
      if (exact && nowMs < exact.expiresAtMs) {
        return { allowed: false, stableKey, reason: 'duplicate_episode' };
      }
      if (Number.isFinite(limit.retryAtMs) && limit.retryAtMs > 0) {
        for (const existing of entries.values()) {
          if (existing.scopeKey !== scopeKey || nowMs >= existing.expiresAtMs) continue;
          if (Number.isFinite(existing.retryAtMs) && existing.retryAtMs > 0) {
            const priorWindowElapsed = nowMs >= existing.retryAtMs;
            const distinctNativeEpisode = incomingEpisodeKey !== undefined
              && existing.episodeKey !== undefined
              && incomingEpisodeKey !== existing.episodeKey;
            if (priorWindowElapsed && distinctNativeEpisode) continue;
            if (Math.abs(existing.retryAtMs - limit.retryAtMs) <= QUOTA_NOTIFY_RESET_WINDOW_TOLERANCE_MS) {
              return { allowed: false, stableKey, reason: 'same_reset_window' };
            }
          }
        }
      } else {
        // Sliding 5-minute conservative cooldown when no accurate reset
        // timestamp exists (avoids resetting at wall-clock bucket edges).
        for (const existing of entries.values()) {
          if (existing.scopeKey !== scopeKey || nowMs >= existing.expiresAtMs) continue;
          if (!Number.isFinite(existing.retryAtMs) || existing.retryAtMs <= 0) {
            return { allowed: false, stableKey, reason: 'fallback_cooldown' };
          }
        }
      }

      const expiresAtMs = Number.isFinite(limit.retryAtMs) && limit.retryAtMs > nowMs
        ? Math.max(nowMs + QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS, limit.retryAtMs)
        : nowMs + QUOTA_NOTIFY_FALLBACK_COOLDOWN_MS;
      entries.delete(stableKey);
      entries.set(stableKey, {
        scopeKey,
        stableKey,
        sessionId,
        accountId: acct,
        ...(incomingEpisodeKey !== undefined ? { episodeKey: incomingEpisodeKey } : {}),
        retryAtMs: limit.retryAtMs,
        notifiedAtMs: nowMs,
        expiresAtMs,
      });
      prune(nowMs);
      return { allowed: true, stableKey };
    },
    clearSession(sessionId, accountId) {
      const acct = accountId?.trim();
      for (const [key, entry] of entries) {
        if (entry.sessionId === sessionId && (acct === undefined || entry.accountId === acct)) {
          entries.delete(key);
        }
      }
    },
    reset() {
      entries.clear();
    },
  };
}

/** Deduplicate `first_prompt_timeout` notices per real user turn across
 *  repeated rechecks and cold-start retries. */
export function claimFirstPromptTimeoutNotice(
  ds: Pick<DaemonSession, 'firstPromptTimeoutNotifiedTurnKeys'>,
  turnId: string,
): boolean {
  const key = turnId.trim();
  if (!key) return false;
  const seen = ds.firstPromptTimeoutNotifiedTurnKeys ??= new Set<string>();
  if (seen.has(key)) return false;
  seen.add(key);
  while (seen.size > MAX_FIRST_PROMPT_TIMEOUT_KEYS) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return true;
}
