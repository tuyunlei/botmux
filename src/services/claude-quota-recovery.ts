import { isTransientRateLimit, type CliUsageLimitState } from '../utils/cli-usage-limit.js';

export interface ClaudeQuotaRefusal {
  id: string;
  nativeId?: string;
  at: number;
  login?: string;
  limit: CliUsageLimitState;
}

/** One recovery attempt granted to one exact input. `runtime` names the
 * worker process and CLI generation that may use it; any other runtime's
 * observation returns an unused claim to the episode. */
interface ClaudeQuotaClaim {
  id: string;
  at: number;
  turnId: string;
  changedLogin?: string;
  runtime?: string;
  automatic?: true;
  attemptedAt?: number;
}

export interface ClaudeQuotaEpisode extends ClaudeQuotaRefusal {
  claim?: ClaudeQuotaClaim;
  notified?: true;
  /** The one automatic attempt this reset allows has been written. */
  automaticAttempted?: true;
  /** Timestamp of the latest written automatic recovery attempt; non-automatic
   *  login-change attempts never postpone the independent 5-hour automatic window. */
  lastAutomaticAttemptAt?: number;
  /** Login keys that already spent a recovery attempt during this episode. */
  usedLogins?: string[];
  /** Latest written recovery attempt; a refusal after it is a new episode. */
  lastAttemptAt?: number;
  /** The owner was told that the spent automatic attempt left automatic
   * inputs waiting for a person. */
  stalledNotified?: true;
}

export interface ClaudeQuotaRecovery {
  active?: ClaudeQuotaEpisode;
  /** Retire replayed transcript records after recovery until the next refusal.
   * A new active refusal supplies its own lower bound. */
  retiredBefore?: number;
}

export type ClaudeQuotaSignal =
  | { kind: 'observe'; runtime?: string }
  | { kind: 'refused'; refusal: ClaudeQuotaRefusal }
  | { kind: 'refusal-login'; episodeId: string; login: string }
  | { kind: 'menu'; episodeId?: string; requestId: string; inputTurnId: string; runtime?: string; automatic?: true; login?: string; canEscape: boolean }
  | { kind: 'attempted'; episodeId: string; claimId: string; turnId: string; at: number }
  | { kind: 'login-recovered'; episodeId: string; claimId?: string; login?: string; copiedFromNativeId?: string; copiedToNativeId?: string; at: number }
  /** The claim was not used, or its attempt ended without model evidence.
   * `requeued` means the attempted input is back in the queue unwritten. */
  | { kind: 'released'; episodeId: string; claimId: string; requeued?: true }
  | { kind: 'answered'; nativeId?: string; turnId?: string; at: number }
  /** Past the reset, the automatic attempt is spent without a result (it
   * failed, was stopped or a restart cut it off) and only automatic inputs wait. */
  | { kind: 'stalled'; episodeId: string; inputTurnId?: string };

/** Only a refusal with quota meaning opens an episode: a quota phrase or a
 * stated reset. Claude's own "not your usage limit" 429s and bare 429s stay on
 * the ordinary error, retry and fallback paths. */
export function isClaudeQuotaRejection(text: string, limit: CliUsageLimitState): boolean {
  if (/not your usage limit|temporarily limiting requests/i.test(text)) return false;
  return /\b(?:hit (?:your )?[\w -]{0,24}limit|[\w-]+ limit (?:has been )?(?:reached|exceeded)|usage limit|out of (?:extra )?usage|quota)\b/i.test(text)
    || !isTransientRateLimit(limit);
}

export const CLAUDE_QUOTA_AUTOMATIC_RETRY_WINDOW_MS = 5 * 60 * 60_000;

export function claudeQuotaRetryReady(episode: ClaudeQuotaEpisode, now: number): boolean {
  return episode.limit.retryReady || episode.limit.retryAtMs <= now;
}

/** True once a spent automatic recovery window has elapsed and a brand-new
 *  reset window warrants one fresh automatic attempt for the queue head. */
export function claudeQuotaAutomaticWindowReady(episode: ClaudeQuotaEpisode, now: number): boolean {
  if (!episode.automaticAttempted) return false;
  const anchorMs = Math.max(
    episode.limit.retryAtMs,
    episode.lastAutomaticAttemptAt ?? episode.lastAttemptAt ?? episode.at,
  );
  return now - anchorMs >= CLAUDE_QUOTA_AUTOMATIC_RETRY_WINDOW_MS;
}

export function advanceClaudeQuota(
  previous: ClaudeQuotaRecovery | undefined,
  signal: ClaudeQuotaSignal,
  now: number,
): ClaudeQuotaRecovery | undefined {
  const active = previous?.active;
  // A retired boundary protects queued deliveries and warm reattach, not
  // archived transcripts. The worker also fences drains to its live generation.
  const retiredBefore = previous?.retiredBefore;
  const current = retiredBefore !== undefined && now - retiredBefore > 24 * 60 * 60_000 ? undefined : previous;
  const claim = active?.claim;
  const release = (requeued = false): ClaudeQuotaRecovery => {
    const { claim: _released, ...episode } = active!;
    if (requeued && claim?.automatic) {
      delete episode.automaticAttempted;
      delete episode.lastAutomaticAttemptAt;
    }
    if (requeued && claim?.changedLogin && episode.usedLogins) {
      const remaining = episode.usedLogins.filter(login => login !== claim.changedLogin);
      if (remaining.length > 0) episode.usedLogins = remaining;
      else delete episode.usedLogins;
    }
    return { active: episode };
  };
  switch (signal.kind) {
    case 'observe':
      // A new worker or CLI generation cannot hold the previous one's grant.
      // A claim granted before the reset is offered again once it passes.
      if (claim && ((signal.runtime && claim.runtime !== signal.runtime)
        || (!claim.attemptedAt && claim.at < active!.limit.retryAtMs && claudeQuotaRetryReady(active!, now)))) return release();
      if (active && !claim && claudeQuotaAutomaticWindowReady(active, now)) {
        const { automaticAttempted: _oldAttempt, lastAutomaticAttemptAt: _oldAutoAt, stalledNotified: _oldStalled, ...episode } = active;
        return { active: { ...episode, limit: { ...episode.limit, retryAtMs: now, retryReady: true } } };
      }
      return current;
    case 'refused': {
      const refusal = signal.refusal;
      if (refusal.at <= (current?.retiredBefore ?? 0)
        || (active && (refusal.id === active.id || refusal.at <= active.at))) return current;
      // Multiple reports during one exhaustion preserve the original deadline
      // and claim. A refusal after a written recovery attempt starts a new episode.
      const attemptAt = claim?.attemptedAt ?? active?.lastAttemptAt;
      if (active && (!attemptAt || refusal.at < attemptAt)
        && (!active.login || !refusal.login || refusal.login === active.login)) return current;
      return { active: refusal };
    }
    case 'refusal-login':
      if (!active || active.id !== signal.episodeId || active.login || active.claim) return current;
      return { active: { ...active, login: signal.login } };
    case 'menu': {
      if (!active || active.id !== signal.episodeId || active.claim || !signal.canEscape) return current;
      const newWindow = Boolean(signal.automatic && claudeQuotaAutomaticWindowReady(active, now));
      if (signal.automatic) {
        if (active.automaticAttempted && !newWindow) return current;
        if (!newWindow && !claudeQuotaRetryReady(active, now)) return current;
      }
      const usedLogins = new Set([...(active.usedLogins ?? []), ...(active.login ? [active.login] : [])]);
      const changed = !signal.automatic
        && !!signal.login
        && !!active.login
        && !usedLogins.has(signal.login);
      // Non-automatic claims strictly require a proven login change to an
      // account that has not already been attempted in this episode.
      if (!signal.automatic && !changed) return current;
      const baseEpisode = newWindow
        ? (() => {
            const { automaticAttempted: _a, lastAutomaticAttemptAt: _aa, stalledNotified: _s, ...rest } = active;
            return { ...rest, limit: { ...rest.limit, retryAtMs: now, retryReady: true } };
          })()
        : active;
      return {
        active: { ...baseEpisode, claim: {
          id: signal.requestId, at: now, turnId: signal.inputTurnId,
          ...(signal.runtime ? { runtime: signal.runtime } : {}),
          ...(signal.automatic ? { automatic: true } : {}),
          ...(changed ? { changedLogin: signal.login } : {}),
        } },
      };
    }
    case 'attempted': {
      if (!active || active.id !== signal.episodeId || !claim
        || claim.id !== signal.claimId || claim.turnId !== signal.turnId || claim.attemptedAt) return current;
      const nextUsedLogins = claim.changedLogin
        ? [...new Set([...(active.usedLogins ?? []), ...(active.login ? [active.login] : []), claim.changedLogin])]
        : active.usedLogins;
      const inheritedAutoAt = active.automaticAttempted && active.lastAutomaticAttemptAt === undefined
        ? (active.lastAttemptAt ?? active.at)
        : active.lastAutomaticAttemptAt;
      return { active: { ...active, ...(claim.automatic
        ? { automaticAttempted: true, lastAutomaticAttemptAt: signal.at }
        : (inheritedAutoAt !== undefined ? { lastAutomaticAttemptAt: inheritedAutoAt } : {})),
        ...(nextUsedLogins ? { usedLogins: nextUsedLogins } : {}),
        lastAttemptAt: signal.at, claim: { ...claim, attemptedAt: signal.at } } };
    }
    case 'login-recovered':
      // A new login is a reason to try, not proof that it has quota. Only a
      // Copy moves the episode to the copied native conversation.
      if (!active || active.id !== signal.episodeId || signal.at <= active.at
        || !signal.copiedToNativeId || signal.copiedFromNativeId !== active.nativeId) return current;
      return { active: { ...active, nativeId: signal.copiedToNativeId } };
    case 'released':
      return active?.id === signal.episodeId && claim?.id === signal.claimId ? release(signal.requeued) : current;
    case 'answered':
      if (!active) return signal.at > (current?.retiredBefore ?? Infinity) ? undefined : current;
      if (signal.at <= Math.max(active.at, claim?.at ?? 0)) return current;
      // While a grant is outstanding, only output after its write proves it.
      if (claim && (!claim.attemptedAt || signal.at < claim.attemptedAt)) return current;
      // Output of the attempted write counts in whichever native conversation
      // the live CLI now writes; unsolicited output must be in the refused one.
      if (!claim && active.nativeId && signal.nativeId !== active.nativeId) return current;
      return { retiredBefore: signal.at };
    case 'stalled':
      if (!active || active.id !== signal.episodeId || claim || !active.automaticAttempted
        || active.stalledNotified || !claudeQuotaRetryReady(active, now)) return current;
      return { active: { ...active, stalledNotified: true } };
  }
}
