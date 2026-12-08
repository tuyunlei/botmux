import type { CliUsageLimitState } from '../utils/cli-usage-limit.js';

export interface ClaudeQuotaRefusal {
  id: string;
  nativeId?: string;
  at: number;
  login?: string;
  limit: CliUsageLimitState;
}

interface ClaudeQuotaClaim {
  id: string;
  at: number;
  turnId: string;
  changedLogin?: string;
  attemptedAt?: number;
}

export interface ClaudeQuotaEpisode extends ClaudeQuotaRefusal {
  claim?: ClaudeQuotaClaim;
  notified?: true;
}

export interface ClaudeQuotaRecovery {
  active?: ClaudeQuotaEpisode;
  /** Retire replayed transcript records after recovery until the next refusal.
   * A new active refusal supplies its own lower bound. */
  retiredBefore?: number;
}

export type ClaudeQuotaSignal =
  | { kind: 'observe' }
  | { kind: 'refused'; refusal: ClaudeQuotaRefusal }
  | { kind: 'refusal-login'; episodeId: string; login: string }
  | { kind: 'menu'; episodeId?: string; requestId: string; humanTurnId: string; login?: string; canEscape: boolean }
  | { kind: 'attempted'; episodeId: string; claimId: string; turnId: string; at: number }
  | { kind: 'login-recovered'; episodeId: string; claimId?: string; login?: string; copiedFromNativeId?: string; at: number }
  | { kind: 'answered'; nativeId?: string; at: number };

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
  switch (signal.kind) {
    case 'observe':
      return current;
    case 'refused': {
      const refusal = signal.refusal;
      if (refusal.at <= (current?.retiredBefore ?? 0)
        || (active && (refusal.id === active.id || refusal.at <= active.at))) return current;
      // Multiple reports during one exhaustion preserve the original deadline
      // and claim. A refusal after the claimed recovery starts a new episode.
      if (active && (!active.claim?.attemptedAt || refusal.at < active.claim.attemptedAt)
        && (!active.login || !refusal.login || refusal.login === active.login)) return current;
      return { active: refusal };
    }
    case 'refusal-login':
      if (!active || active.id !== signal.episodeId || active.login || active.claim) return current;
      return { active: { ...active, login: signal.login } };
    case 'menu': {
      if (!active || active.id !== signal.episodeId || active.claim || !signal.canEscape) return current;
      const changed = !!(active.login && signal.login && active.login !== signal.login);
      if (!changed && !active.limit.retryReady && active.limit.retryAtMs > now) return current;
      return {
        active: { ...active, claim: {
          id: signal.requestId, at: now, turnId: signal.humanTurnId,
          ...(changed ? { changedLogin: signal.login } : {}),
        } },
      };
    }
    case 'attempted':
      if (!active || active.id !== signal.episodeId || !active.claim
        || active.claim.id !== signal.claimId || active.claim.turnId !== signal.turnId || active.claim.attemptedAt) return current;
      return { active: { ...active, claim: { ...active.claim, attemptedAt: signal.at } } };
    case 'login-recovered':
      if (!active || active.id !== signal.episodeId || signal.at <= active.at) return current;
      if (!(signal.claimId && active.claim?.id === signal.claimId && active.claim.changedLogin)
        && !(active.login && signal.login && signal.login !== active.login)
        && !(signal.copiedFromNativeId && signal.copiedFromNativeId === active.nativeId)) return current;
      return { retiredBefore: signal.at };
    case 'answered':
      if (!active) return signal.at > (current?.retiredBefore ?? Infinity) ? undefined : current;
      if (signal.at <= Math.max(active.at, active.claim?.at ?? 0)) return current;
      if (active.nativeId && signal.nativeId !== active.nativeId
        && !active.claim?.changedLogin) return current;
      return { retiredBefore: signal.at };
  }
}
