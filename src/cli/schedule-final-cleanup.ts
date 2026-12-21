import { parseScheduledTurnId } from '../core/scheduled-turn-provenance.js';
import type { TurnSendKind } from '../services/turn-send-ledger.js';

export interface ScheduleFinalCleanupPlanInput {
  requested: boolean;
  responseKind?: TurnSendKind;
  turnId?: string;
  explicitTaskId?: string;
  incompatible: readonly string[];
}

export type ScheduleFinalCleanupPlan =
  | { ok: true; taskId?: string }
  | { ok: false; error: string };

/**
 * Resolve the exact task alias (`self` or explicit task id) removed after a
 * confirmed final answer is delivered. The owning daemon resolves `self` from
 * its authoritative task/run binding and enforces the session scope.
 */
export function planScheduleFinalCleanup(
  input: ScheduleFinalCleanupPlanInput,
): ScheduleFinalCleanupPlan {
  if (!input.requested) return { ok: true };
  if (input.responseKind !== 'final') {
    return {
      ok: false,
      error: '--schedule-remove-self 只能与显式 --response-kind final 一起使用',
    };
  }
  if (input.incompatible.length > 0) {
    return {
      ok: false,
      error: `--schedule-remove-self 不支持这些发送形态：${input.incompatible.join(', ')}`,
    };
  }
  const taskId = input.explicitTaskId?.trim() || parseScheduledTurnId(input.turnId ?? '') || 'self';
  return { ok: true, taskId };
}
