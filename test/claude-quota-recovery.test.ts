import { describe, expect, it } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { advanceClaudeQuota, isClaudeQuotaRejection, type ClaudeQuotaRefusal } from '../src/services/claude-quota-recovery.js';
import { structuredRateLimitState } from '../src/utils/cli-usage-limit.js';

const a: ClaudeQuotaRefusal = {
  id: 'refusal-a', nativeId: 'native', at: 1_000, login: 'a',
  limit: { limited: true, kind: 'usage', retryAtMs: 5_000, retryLabel: 'later', retryReady: false },
};
const menu = {
  kind: 'menu', episodeId: a.id, inputTurnId: 'human', requestId: 'permit-a', canEscape: true,
} as const;

describe('Claude quota recovery in the daemon session record', () => {
  it('accepts the daemon quota receipt while the same worker rebinds its runtime', () => {
    expect(admitSessionCommand('claude_quota_state', undefined)).toEqual({ allowed: true });
  });
  it('picks the FIFO head input regardless of sender type (skips recalled)', () => {
    const first = { turnId: 'om_unknown' };
    const pick = loadWorkerFunction<() => typeof first | undefined>('claudeQuotaHeadInput', {
      pendingMessages: [
        { turnId: 'om_recalled' },
        first,
        { turnId: 'om_bot', trustedCaller: { senderType: 'bot' } },
        { turnId: 'om_human', trustedCaller: { senderType: 'user' } },
      ],
      claudeQuotaInputRecalled: (item: { turnId?: string }) => item.turnId === 'om_recalled',
    });
    expect(pick()).toBe(first);
  });

  it('survives a restart and permits one automatic attempt after the deadline while requiring changed login before/after', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const restored = JSON.parse(JSON.stringify(initial));
    expect(advanceClaudeQuota(restored, { kind: 'observe' }, 2_000)).toEqual(initial);
    expect(advanceClaudeQuota(restored, menu, 4_999)).toEqual(initial);
    // Without automatic flag or a proven login change, non-automatic menu stays denied even past reset.
    expect(advanceClaudeQuota(restored, menu, 5_000)).toEqual(initial);
    expect(advanceClaudeQuota(restored, { ...menu, login: 'a' }, 5_000)).toEqual(initial);
    const autoMenu = { ...menu, automatic: true } as const;
    const claimed = advanceClaudeQuota(restored, autoMenu, 5_000);
    expect(claimed?.active?.claim).toEqual({ id: 'permit-a', at: 5_000, turnId: 'human', automatic: true });
    expect(advanceClaudeQuota(claimed, { ...autoMenu, requestId: 'second' }, 6_000)).toBe(claimed);
    expect(advanceClaudeQuota(claimed, { kind: 'answered', at: 6_100, nativeId: a.nativeId }, 6_100)).toBe(claimed);
    const attempted = advanceClaudeQuota(claimed, { kind: 'attempted', episodeId: a.id, claimId: 'permit-a', turnId: 'human', at: 6_000 }, 6_000);
    expect(advanceClaudeQuota(attempted, { kind: 'answered', at: 6_100, nativeId: a.nativeId }, 6_100))
      .toEqual({ retiredBefore: 6_100 });
  });

  it('records a login only for the same still-unclaimed refusal', () => {
    const refusal = { ...a, login: undefined };
    const pending = advanceClaudeQuota(undefined, { kind: 'refused', refusal }, a.at);
    expect(pending?.active).toEqual(refusal);
    expect(advanceClaudeQuota(pending, { ...menu, login: 'b' }, 2_000)).toBe(pending);
    const evidence = { kind: 'refusal-login', episodeId: a.id, login: 'a' } as const;
    expect(advanceClaudeQuota(pending, { ...evidence, episodeId: 'previous' }, 2_000)).toBe(pending);
    const backed = advanceClaudeQuota(pending, evidence, 2_000);
    expect(backed?.active).toEqual(a);
    const claim = advanceClaudeQuota(backed, { ...menu, login: 'b' }, 2_001);
    expect(claim?.active?.claim?.changedLogin).toBe('b');
    expect(advanceClaudeQuota(claim, { ...evidence, login: 'c' }, 2_001)).toBe(claim);
  });

  it('treats a changed login as a reason to try, and only the attempt decides the episode', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const claimed = advanceClaudeQuota(initial, { ...menu, login: 'b' }, 3_000);
    expect(claimed?.active?.claim?.changedLogin).toBe('b');
    const recovered = advanceClaudeQuota(claimed, {
      kind: 'login-recovered', episodeId: a.id, claimId: 'permit-a', at: 3_001,
    }, 3_001);
    expect(recovered).toBe(claimed);
    // Output before the granted write is not evidence for the new login.
    expect(advanceClaudeQuota(claimed, { kind: 'answered', at: 3_002, nativeId: a.nativeId }, 3_002)).toBe(claimed);
    const attempted = advanceClaudeQuota(claimed, {
      kind: 'attempted', episodeId: a.id, claimId: 'permit-a', turnId: 'human', at: 3_010,
    }, 3_010);
    // The new login is spent too: its refusal is a new episode with its own deadline.
    const b = { ...a, id: 'refusal-b', login: 'b', at: 3_020 };
    expect(advanceClaudeQuota(attempted, { kind: 'refused', refusal: b }, 3_020)).toEqual({ active: b });
    // Or it answers, in whichever native conversation the CLI now writes.
    expect(advanceClaudeQuota(attempted, { kind: 'answered', at: 3_030, nativeId: 'copied' }, 3_030))
      .toEqual({ retiredBefore: 3_030 });
  });

  it('moves the episode to a copied conversation without retiring it', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const copied = advanceClaudeQuota(initial, {
      kind: 'login-recovered', episodeId: a.id, copiedFromNativeId: 'native', copiedToNativeId: 'copy', at: 2_000,
    }, 2_000);
    expect(copied).toEqual({ active: { ...a, nativeId: 'copy' } });
    expect(advanceClaudeQuota(copied, { kind: 'answered', at: 2_100, nativeId: 'native' }, 2_100)).toBe(copied);
    expect(advanceClaudeQuota(copied, { kind: 'answered', at: 2_100, nativeId: 'copy' }, 2_100)).toEqual({ retiredBefore: 2_100 });
  });

  it('returns unused or failed grants without leaving claim fields behind', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at)!;
    const auto = { ...menu, automatic: true, runtime: 'w1:1' } as const;
    const claimed = advanceClaudeQuota(initial, auto, 5_000);
    expect(claimed?.active?.claim).toEqual({ id: 'permit-a', at: 5_000, turnId: 'human', runtime: 'w1:1', automatic: true });
    // The same runtime keeps it; a replacement worker or CLI generation returns it.
    expect(advanceClaudeQuota(claimed, { kind: 'observe', runtime: 'w1:1' }, 5_001)).toBe(claimed);
    expect(advanceClaudeQuota(claimed, { kind: 'observe', runtime: 'w2:1' }, 5_001)).toEqual(initial);
    expect(advanceClaudeQuota(claimed, { kind: 'released', episodeId: a.id, claimId: 'other' }, 5_001)).toBe(claimed);
    expect(advanceClaudeQuota(claimed, { kind: 'released', episodeId: a.id, claimId: 'permit-a' }, 5_001)).toEqual(initial);
    // A changed-login grant taken before the reset is offered again once it passes.
    const early = advanceClaudeQuota(advanceClaudeQuota(initial, { kind: 'refusal-login', episodeId: a.id, login: 'a' }, 1_100),
      { ...menu, login: 'b' }, 2_000);
    expect(advanceClaudeQuota(early, { kind: 'observe' }, 4_999)).toBe(early);
    expect(advanceClaudeQuota(early, { kind: 'observe' }, 5_000)?.active?.claim).toBeUndefined();
    // A written attempt that ends without output goes back to holding; the
    // next refusal after it opens a new episode.
    const attempted = advanceClaudeQuota(claimed, { kind: 'attempted', episodeId: a.id, claimId: 'permit-a', turnId: 'human', at: 5_010 }, 5_010);
    expect(advanceClaudeQuota(attempted, { kind: 'observe' }, 9_000)).toBe(attempted);
    const back = advanceClaudeQuota(attempted, { kind: 'released', episodeId: a.id, claimId: 'permit-a' }, 5_020);
    expect(back).toEqual({ active: { ...a, automaticAttempted: true, lastAttemptAt: 5_010, lastAutomaticAttemptAt: 5_010 } });
    expect(advanceClaudeQuota(back, { kind: 'refused', refusal: { ...a, id: 'late', at: 5_005 } }, 5_030)).toBe(back);
    const renewed = { ...a, id: 'after-attempt', at: 5_040 };
    expect(advanceClaudeQuota(back, { kind: 'refused', refusal: renewed }, 5_040)).toEqual({ active: renewed });
  });

  it('allows one automatic attempt per reset after the deadline', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at)!;
    const auto = { ...menu, inputTurnId: 'schedule:a1b2c3d4:x', automatic: true, login: 'b' } as const;
    expect(advanceClaudeQuota(initial, auto, 4_999)).toBe(initial);
    const claimed = advanceClaudeQuota(initial, auto, 5_000);
    expect(claimed?.active?.claim).toEqual({ id: 'permit-a', at: 5_000, turnId: 'schedule:a1b2c3d4:x', automatic: true });
    const attempted = advanceClaudeQuota(claimed, { kind: 'attempted', episodeId: a.id, claimId: 'permit-a', turnId: 'schedule:a1b2c3d4:x', at: 5_100 }, 5_100);
    expect(attempted?.active?.automaticAttempted).toBe(true);
    const failed = advanceClaudeQuota(attempted, { kind: 'released', episodeId: a.id, claimId: 'permit-a' }, 5_200);
    expect(advanceClaudeQuota(failed, { ...auto, requestId: 'again' }, 5_300)).toBe(failed);
    // Same account or missing login never receives a second non-automatic claim.
    expect(advanceClaudeQuota(failed, { ...menu, requestId: 'same-login', login: 'a' }, 5_300)).toBe(failed);
    expect(advanceClaudeQuota(failed, { ...menu, requestId: 'no-login' }, 5_300)).toBe(failed);
    // A proven changed login B gets one non-automatic claim, then B is deduplicated too.
    const changedB = advanceClaudeQuota(failed, { ...menu, requestId: 'person-b', login: 'b' }, 5_300);
    expect(changedB?.active?.claim?.id).toBe('person-b');
    const attemptedB = advanceClaudeQuota(changedB, { kind: 'attempted', episodeId: a.id, claimId: 'person-b', turnId: 'human', at: 5_310 }, 5_310);
    const failedB = advanceClaudeQuota(attemptedB, { kind: 'released', episodeId: a.id, claimId: 'person-b' }, 5_320);
    expect(advanceClaudeQuota(failedB, { ...menu, requestId: 'person-b-again', login: 'b' }, 5_330)).toBe(failedB);
    expect(advanceClaudeQuota(failedB, { ...menu, requestId: 'person-c', login: 'c' }, 5_330)?.active?.claim?.id).toBe('person-c');
    // An attempt that went back into the queue unwritten keeps its chance.
    const requeued = advanceClaudeQuota(attempted, { kind: 'released', episodeId: a.id, claimId: 'permit-a', requeued: true }, 5_200);
    expect(requeued?.active?.automaticAttempted).toBeUndefined();
    expect(advanceClaudeQuota(requeued, { ...auto, requestId: 'again' }, 5_300)?.active?.claim?.id).toBe('again');
    // A spent chance with only automatic inputs waiting is reported once,
    // including when a new worker took the attempt's claim back.
    const stalled = { kind: 'stalled', episodeId: a.id, inputTurnId: 'schedule:a1b2c3d4:y' } as const;
    expect(advanceClaudeQuota(attempted, stalled, 5_300)).toBe(attempted);
    expect(advanceClaudeQuota(requeued, stalled, 5_300)).toBe(requeued);
    const taken = advanceClaudeQuota(attempted, { kind: 'observe', runtime: 'next-worker:1' }, 5_300);
    expect(taken?.active?.claim).toBeUndefined();
    const told = advanceClaudeQuota(taken, stalled, 5_400);
    expect(told?.active?.stalledNotified).toBe(true);
    expect(advanceClaudeQuota(told, stalled, 5_500)).toBe(told);
    expect(advanceClaudeQuota(told, { ...menu, requestId: 'person-same', login: 'a' }, 5_500)).toBe(told);
    expect(advanceClaudeQuota(told, { ...menu, requestId: 'person', login: 'b' }, 5_500)?.active?.claim?.id).toBe('person');
  });

  it('opens an episode only for a refusal with quota meaning', () => {
    const at = Date.UTC(2026, 11, 9, 4);
    const now = new Date(at);
    const verdict = (text: string) => isClaudeQuotaRejection(text, structuredRateLimitState(text, now, at));
    expect(verdict('API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited')).toBe(false);
    expect(verdict('API Error: 429 rate_limit_error')).toBe(false);
    expect(verdict("You've hit your weekly limit · resets Dec 7 at 5pm (Asia/Singapore)")).toBe(true);
    expect(verdict('Fable limit reached ∙ resets 3pm')).toBe(true);
    expect(verdict('Claude usage limit reached. Your limit will reset at 5pm.')).toBe(true);
  });

  it('only a refusal belonging after the actual attempt replaces the consumed claim', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const claimed = advanceClaudeQuota(initial, { ...menu, automatic: true }, 5_000);
    const second = { ...a, id: 'refusal-b', at: 5_010 };
    expect(advanceClaudeQuota(claimed, { kind: 'refused', refusal: second }, 5_010)).toBe(claimed);
    const attempted = advanceClaudeQuota(claimed, {
      kind: 'attempted', episodeId: a.id, claimId: 'permit-a', turnId: 'human', at: 5_009,
    }, 5_009);
    expect(advanceClaudeQuota(attempted, { kind: 'refused', refusal: second }, 5_010)).toEqual({ active: second });
  });

  it('keeps an incomplete menu write-blocked and retires the watermark with new model evidence or age', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    expect(advanceClaudeQuota(initial, { ...menu, canEscape: false, login: 'b' }, 6_000)).toBe(initial);
    const retired = { retiredBefore: 7_000 };
    expect(advanceClaudeQuota(retired, { kind: 'answered', at: 7_001, nativeId: a.nativeId }, 7_001)).toBeUndefined();
    expect(advanceClaudeQuota(retired, { kind: 'observe' }, 7_001 + 24 * 60 * 60_000)).toBeUndefined();
  });
});
