import { describe, expect, it } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { admitSessionCommand } from '../src/services/session-command-gateway.js';
import { advanceClaudeQuota, type ClaudeQuotaRefusal } from '../src/services/claude-quota-recovery.js';

const a: ClaudeQuotaRefusal = {
  id: 'refusal-a', nativeId: 'native', at: 1_000, login: 'a',
  limit: { limited: true, kind: 'usage', retryAtMs: 5_000, retryLabel: 'later', retryReady: false },
};
const menu = {
  kind: 'menu', episodeId: a.id, humanTurnId: 'human', requestId: 'permit-a', canEscape: true,
} as const;

describe('Claude quota recovery in the daemon session record', () => {
  it('accepts the daemon quota receipt while the same worker rebinds its runtime', () => {
    expect(admitSessionCommand('claude_quota_state', undefined)).toEqual({ allowed: true });
  });
  it('chooses only a host-verified human for a recovery grant', () => {
    const trusted = { turnId: 'om_human', trustedCaller: { senderType: 'user' } };
    const pick = loadWorkerFunction<() => typeof trusted | undefined>('claudeQuotaHumanInput', {
      pendingMessages: [
        { turnId: 'om_unknown' },
        { turnId: 'om_bot', trustedCaller: { senderType: 'bot' } },
        { turnId: 'om_recovery', trustedCaller: { senderType: 'user', source: 'failed_turn_recovery' } },
        trusted,
      ],
      isClaudeOrdinaryImPrompt: () => true,
    });
    expect(pick()).toBe(trusted);
  });

  it('survives a restart and permits one named human attempt after the deadline', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const restored = JSON.parse(JSON.stringify(initial));
    expect(advanceClaudeQuota(restored, { kind: 'observe' }, 2_000)).toEqual(initial);
    expect(advanceClaudeQuota(restored, menu, 4_999)).toEqual(initial);
    const claimed = advanceClaudeQuota(restored, menu, 5_000);
    expect(claimed?.active?.claim).toEqual({ id: 'permit-a', at: 5_000, turnId: 'human' });
    expect(advanceClaudeQuota(claimed, { ...menu, requestId: 'second' }, 6_000)).toBe(claimed);
    expect(advanceClaudeQuota(claimed, { kind: 'answered', at: 6_100, nativeId: a.nativeId }, 6_100))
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

  it('replaces a settled refusal on the same native id and a second switch has its own claim', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const claimed = advanceClaudeQuota(initial, { ...menu, login: 'b' }, 3_000);
    expect(claimed?.active?.claim?.changedLogin).toBe('b');
    const recovered = advanceClaudeQuota(claimed, {
      kind: 'login-recovered', episodeId: a.id, claimId: 'permit-a', at: 3_001,
    }, 3_001);
    expect(recovered).toEqual({ retiredBefore: 3_001 });
    expect(advanceClaudeQuota(recovered, { kind: 'refused', refusal: { ...a, at: 2_999 } }, 4_000)).toBe(recovered);
    const b = { ...a, id: 'refusal-b', login: 'b', at: 4_000 };
    const next = advanceClaudeQuota(recovered, { kind: 'refused', refusal: b }, 4_000);
    expect(next).toEqual({ active: b });
    const nextClaim = advanceClaudeQuota(next, { ...menu, episodeId: b.id, login: 'c', requestId: 'permit-b' }, 4_001);
    expect(nextClaim?.active?.claim?.id).toBe('permit-b');
  });

  it('only a refusal belonging after the actual attempt replaces the consumed claim', () => {
    const initial = advanceClaudeQuota(undefined, { kind: 'refused', refusal: a }, a.at);
    const claimed = advanceClaudeQuota(initial, menu, 5_000);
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
