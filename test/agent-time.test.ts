import { describe, expect, it } from 'vitest';
import { formatAgentTime } from '../src/utils/agent-time.js';

describe('formatAgentTime', () => {
  it('uses the historical offset at each instant during the DST fallback', () => {
    expect(formatAgentTime('2026-11-01T05:30:00.987Z', 'America/New_York')).toBe('2026-11-01T01:30:00-04:00');
    expect(formatAgentTime('2026-11-01T06:30:00.987Z', 'America/New_York')).toBe('2026-11-01T01:30:00-05:00');
  });

  it('uses the process local timezone by default and for an invalid override', () => {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(formatAgentTime(1796734231098)).toBe(formatAgentTime(1796734231098, local));
    expect(formatAgentTime(1796734231098, 'invalid/zone')).toBe(formatAgentTime(1796734231098, local));
    expect(formatAgentTime(null)).toBeUndefined();
    expect(formatAgentTime('')).toBeUndefined();
    expect(formatAgentTime('invalid')).toBeUndefined();
  });
});
