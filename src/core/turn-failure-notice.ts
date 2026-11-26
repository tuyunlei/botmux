export const TURN_FAILURE_NOTICE_MODES = ['group', 'owner', 'off'] as const;
export type TurnFailureNoticeMode = typeof TURN_FAILURE_NOTICE_MODES[number];

export function normalizeTurnFailureNoticeMode(value: unknown): TurnFailureNoticeMode | undefined {
  return TURN_FAILURE_NOTICE_MODES.find(mode => mode === value);
}

/**
 * A trigger turn whose model reply goes back to its caller (a webhook or
 * agent trigger with suppressed final output) still reports a runtime failure
 * in the conversation by default: a redacted diagnostic plus the usual
 * failure card. Choosing `owner` or `off` opts out of that and leaves such a
 * failure with the caller only.
 */
export function triggerFailureStaysWithCaller(mode: TurnFailureNoticeMode | undefined): boolean {
  return mode === 'owner' || mode === 'off';
}

export type TurnFailureAudience = { kind: 'chat' } | { kind: 'owner'; openId: string } | { kind: 'skip' };

export function turnFailureAudience(
  mode: TurnFailureNoticeMode | undefined,
  suppressed: boolean,
  ownerOpenId?: string,
): TurnFailureAudience {
  if (suppressed || mode === 'off') return { kind: 'skip' };
  if (mode === 'owner') return ownerOpenId ? { kind: 'owner', openId: ownerOpenId } : { kind: 'skip' };
  return { kind: 'chat' };
}
