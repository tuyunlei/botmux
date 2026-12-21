import { createHash } from 'node:crypto';
import type { ScheduledTask } from '../types.js';

/**
 * Authorization-generation fingerprint for a scheduled task.
 *
 * The schedule management gate authorizes against a snapshot, but the member
 * list / talk checks are async. Ownership can move (claim card, dashboard
 * creator edit, chat retarget) while that wait is in flight or in the microtask
 * gap before the synchronous mutation. The scheduler mutators compare this
 * fingerprint inside their synchronous read-modify-write transaction so the
 * write can only land on the exact task generation the caller was authorized
 * for (compare-and-set, no schema migration: the fingerprint is derived from
 * existing fields).
 *
 * Deliberately excludes runtime/status fields (enabled, nextRunAt, lastStatus,
 * …) which change on every tick and are not authorization inputs.
 */
export function scheduleTaskAuthorizationFingerprint(task: ScheduledTask): string {
  const claim = task.runAsClaim;
  return JSON.stringify([
    task.chatId ?? '',
    task.chatType ?? '',
    task.larkAppId ?? '',
    task.creatorLarkAppId ?? '',
    task.ownerOpenId ?? '',
    task.ownerUnionId ?? '',
    task.ownerAccess ?? '',
    claim ? [claim.larkAppId, claim.openId, claim.unionId] : null,
  ]);
}

/** Opaque, fixed-size card revision. The raw fingerprint contains user and chat
 * identifiers and must not be copied into a callback value. This digest is a
 * concurrency token, never a substitute for the operator permission check. */
export function scheduleTaskAuthorizationRevision(task: ScheduledTask): string {
  return createHash('sha256').update(scheduleTaskAuthorizationFingerprint(task)).digest('base64url');
}

/** Thrown by a management mutator when the live task generation no longer
 *  matches the fingerprint the gate authorized. The write did not happen. */
export class ScheduleTaskGenerationConflictError extends Error {
  readonly taskId: string;
  constructor(taskId: string) {
    super(`schedule_task_generation_changed:${taskId}`);
    this.name = 'ScheduleTaskGenerationConflictError';
    this.taskId = taskId;
  }
}

/** Full definition + runtime state CAS token for managed schedule mutations.
 *  Unlike the authorization-only fingerprint, this detects concurrent pause,
 *  disable, completion, active-run changes, prompt/schedule/trigger edits, and
 *  destination/directory changes inside SQLite transactions. */
export function scheduleTaskRevisionFingerprint(
  task: ScheduledTask,
  activeRunVersion?: number,
): string {
  const claim = task.runAsClaim;
  const payload = JSON.stringify([
    task.id ?? '',
    task.larkAppId ?? '',
    task.chatId ?? '',
    task.chatIds ?? null,
    task.chatType ?? '',
    task.executionPosition ?? '',
    task.rootMessageId ?? '',
    task.scope ?? '',
    task.deliver ?? '',
    task.workingDir ?? '',
    task.name ?? '',
    task.schedule ?? '',
    task.prompt ?? '',
    task.calendar ?? null,
    task.calendarDayType ?? null,
    task.silent === true,
    task.followActive === true,
    task.topicTitle ?? null,
    task.model ?? null,
    task.reasoningEffort ?? null,
    task.resultDelivery ?? null,
    task.untilDone ? { deadline: task.untilDone.deadline ?? null, retryMinutes: task.untilDone.retryMinutes ?? null, status: task.untilDone.status ?? null } : null,
    task.notify ?? null,
    task.messageTrigger ?? null,
    task.preconditionRef ?? null,
    task.enabled === true,
    task.disabledReason ?? null,
    task.manualRunRequested === true,
    task.manualRunAuthorization?.runId ?? null,
    task.deferredRun?.runId ?? null,
    task.nextRunAt ?? null,
    task.nextRunTimeZone ?? null,
    task.lastRunId ?? null,
    task.lastStatus ?? null,
    task.creatorLarkAppId ?? '',
    task.ownerOpenId ?? '',
    task.ownerUnionId ?? '',
    task.ownerAccess ?? '',
    claim ? [claim.larkAppId, claim.openId, claim.unionId] : null,
  ]);
  const digest = createHash('sha256').update(payload).digest('hex');
  return activeRunVersion !== undefined ? `rev1:${digest}:v${activeRunVersion}` : `rev1:${digest}`;
}

/** Shared by the scheduler's early check and each store's atomic write. The
 * store invocation must sit inside its SQLite transaction / file lock. */
export function assertScheduleTaskGeneration(
  task: ScheduledTask,
  expectedFingerprint: string | undefined,
  activeRunVersion?: number,
): void {
  if (expectedFingerprint === undefined) return;
  let actual: string;
  if (expectedFingerprint.startsWith('rev1:')) {
    actual = /:v\d+$/.test(expectedFingerprint)
      ? scheduleTaskRevisionFingerprint(task, activeRunVersion ?? 0)
      : scheduleTaskRevisionFingerprint(task);
  } else {
    actual = scheduleTaskAuthorizationFingerprint(task);
  }
  if (actual !== expectedFingerprint) {
    throw new ScheduleTaskGenerationConflictError(task.id);
  }
}
