// src/core/schedule-follow-active.ts
//
// `botmux schedule add --follow-active`: a topic task whose landing point is
// re-resolved at every fire. Order of resolution:
//
//   1. The topic it last landed in (task.rootMessageId; the creation topic
//      until the first fire) is still OPEN — some bot holds an active session
//      under that root — AND a human has spoken in it: fire there. A person
//      who keeps a topic open keeps receiving there; nothing moves, even if
//      they spoke somewhere else more recently.
//   2. Otherwise fire into the topic in this chat where a HUMAN most recently
//      spoke. Only human input counts (Session.lastHumanMessageAt), never
//      lastMessageAt — a sentinel firing every 30 minutes would otherwise
//      keep its own topic "active" forever and follow itself. The lookup spans
//      every bot's session store: where the person is, is a property of the
//      person, not of the bot.
//   3. No open topic with human activity anywhere — but the last landing point
//      is still open (bot-only: e.g. the fresh topic this task opened itself,
//      or sessions created before lastHumanMessageAt existed): stay there.
//      Opening another topic would not bring the task closer to anyone.
//   4. Nothing open at all: open a fresh top-level topic for this fire (same
//      as `--new-topic`), and remember it as the new landing point.
//
// Step 1 deliberately requires human activity: a topic held open only by the
// task's own session must not pin the task (that is why step 3 sits AFTER
// step 2 — a bot-only landing point yields to any topic where a person is).
//
// Whatever step resolves becomes task.rootMessageId, so "the topic it last
// landed in" is always a real place the task has written to.
import * as sessionStore from '../services/session-store.js';
import * as scheduleStore from '../services/schedule-store.js';
import { logger } from '../utils/logger.js';
import { parseScheduledTurnId } from './scheduled-turn-provenance.js';
import type { ScheduledTask, Session } from '../types.js';

export interface AcceptedActivityEntry {
  /** Causal chain key: `<appId>:<taskId>` for scheduled task runs, or `''` for non-task inputs. */
  key: string;
  at: string;
  seq?: number;
}

export type FollowActiveCandidate = Pick<Session, 'chatId' | 'rootMessageId' | 'scope' | 'lastHumanMessageAt'> & {
  larkAppId?: string;
  recentActivities?: readonly AcceptedActivityEntry[];
};

const MAX_ACCEPTED_ACTIVITY_RECEIPTS = 64;
const MAX_TURN_CAUSAL_KEYS = 32;

export function followActiveTaskCausalKey(task: Pick<ScheduledTask, 'larkAppId' | 'id'>): string {
  return `${task.larkAppId ?? ''}:${task.id}`;
}

/** Persist the inherited causal key for a derived turn (e.g. `self:job` continuation
 *  or retry) so follow-active never guesses causality from turnId text prefixes. */
export function bindTurnCausalActivityKey(
  session: Pick<Session, 'turnCausalKeys'>,
  turnId: string,
  causalKey: string,
): void {
  if (!turnId) return;
  const map: Record<string, string> = { ...(session.turnCausalKeys ?? {}) };
  delete map[turnId];
  map[turnId] = causalKey;
  const keys = Object.keys(map);
  while (keys.length > MAX_TURN_CAUSAL_KEYS) {
    const oldest = keys.shift();
    if (oldest !== undefined) delete map[oldest];
  }
  session.turnCausalKeys = map;
}

/** Resolve the causal chain key (`<appId>:<taskId>` or `''`) from durable
 *  session run bindings and inherited continuation keys rather than guessing
 *  from turnId string prefixes. */
export function resolveSessionCausalActivityKey(
  session: Pick<Session, 'scheduledRun' | 'scheduledRuns' | 'turnCausalKeys'>,
  appId: string | undefined,
  turnId?: string,
  explicitCausalKey?: string,
): string {
  if (explicitCausalKey !== undefined) return explicitCausalKey;
  if (turnId) {
    const inherited = session.turnCausalKeys?.[turnId];
    if (inherited !== undefined) return inherited;
    const bound = session.scheduledRuns?.[turnId]
      ?? (session.scheduledRun?.turnId === turnId ? session.scheduledRun : undefined);
    if (bound?.taskId) return followActiveTaskCausalKey({ larkAppId: appId, id: bound.taskId });
    const parsedTaskId = parseScheduledTurnId(turnId);
    if (parsedTaskId) return followActiveTaskCausalKey({ larkAppId: appId, id: parsedTaskId });
  }
  return '';
}

/** Update a session's bounded (max 2 distinct causal keys) activity tracker when
 *  a real input is accepted. Deduplicates by `(session, turn, attempt)` receipt
 *  so replays and dual admission hooks never bump `seq` or refresh `at`. */
export function recordAcceptedSessionActivity(
  session: Pick<Session, 'recentActivities' | 'lastAcceptedActivitySeq' | 'acceptedActivityReceipts'>,
  key: string,
  atIso: string = new Date().toISOString(),
  receiptKey?: string,
): boolean {
  if (receiptKey) {
    const receipts = session.acceptedActivityReceipts ?? [];
    if (receipts.includes(receiptKey)) return false;
    const nextReceipts = [...receipts, receiptKey];
    session.acceptedActivityReceipts = nextReceipts.length > MAX_ACCEPTED_ACTIVITY_RECEIPTS
      ? nextReceipts.slice(nextReceipts.length - MAX_ACCEPTED_ACTIVITY_RECEIPTS)
      : nextReceipts;
  }
  const nextSeq = (session.lastAcceptedActivitySeq ?? 0) + 1;
  session.lastAcceptedActivitySeq = nextSeq;
  const kept = (session.recentActivities ?? []).filter(entry => entry.key !== key);
  kept.push({ key, at: atIso, seq: nextSeq });
  kept.sort((a, b) => {
    const dt = Date.parse(b.at) - Date.parse(a.at);
    return dt !== 0 ? dt : (b.seq ?? 0) - (a.seq ?? 0);
  });
  session.recentActivities = kept.slice(0, 2);
  return true;
}

function isThreadRootOf(chatId: string, s: FollowActiveCandidate): boolean {
  if (s.chatId !== chatId) return false;
  if (s.scope === 'chat') return false;
  if (!s.rootMessageId || s.rootMessageId === chatId) return false;
  return true;
}

/** Find the newest accepted activity entry that does NOT belong to `excludeTaskKey`.
 *  Legacy rows without `recentActivities` are treated as unknown (never backfilled
 *  from `lastHumanMessageAt`). */
function latestExternalActivity(
  s: FollowActiveCandidate,
  excludeTaskKey: string | undefined,
): { atMs: number; seq: number } | undefined {
  const entries = s.recentActivities;
  if (!entries || entries.length === 0) return undefined;
  let best: { atMs: number; seq: number } | undefined;
  for (const entry of entries) {
    if (!entry || (excludeTaskKey && entry.key === excludeTaskKey)) continue;
    const atMs = Date.parse(entry.at);
    if (!Number.isFinite(atMs)) continue;
    const seq = typeof entry.seq === 'number' && Number.isFinite(entry.seq) ? entry.seq : 0;
    if (!best || atMs > best.atMs || (atMs === best.atMs && seq > best.seq)) {
      best = { atMs, seq };
    }
  }
  return best;
}

/**
 * "Open" predicate. `candidates` are the ACTIVE thread-scope sessions of the
 * chat; a root that still appears among them is open.
 */
export function isTopicOpen(
  chatId: string,
  rootMessageId: string | undefined,
  candidates: Iterable<FollowActiveCandidate>,
): boolean {
  if (!rootMessageId) return false;
  for (const s of candidates) {
    if (isThreadRootOf(chatId, s) && s.rootMessageId === rootMessageId) return true;
  }
  return false;
}

/**
 * Step 1 predicate: open AND has accepted activity outside this task's own causal chain.
 */
export function isTopicHumanHeld(
  chatId: string,
  rootMessageId: string | undefined,
  candidates: Iterable<FollowActiveCandidate>,
  excludeTaskKey?: string,
): boolean {
  if (!rootMessageId) return false;
  for (const s of candidates) {
    if (isThreadRootOf(chatId, s) && s.rootMessageId === rootMessageId
      && latestExternalActivity(s, excludeTaskKey) !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * Step 2 selection: among open thread-scope sessions of `chatId`, pick the root
 * with the newest accepted activity outside `excludeTaskKey` (ties break by seq,
 * then stable lexicographical rootMessageId).
 */
export function pickMostRecentHumanTopic(
  chatId: string,
  candidates: Iterable<FollowActiveCandidate>,
  excludeTaskKey?: string,
): string | undefined {
  let bestRoot: string | undefined;
  let bestAt = -Infinity;
  let bestSeq = -Infinity;
  for (const s of candidates) {
    if (!isThreadRootOf(chatId, s)) continue;
    const latest = latestExternalActivity(s, excludeTaskKey);
    if (!latest) continue;
    const root = s.rootMessageId!;
    if (latest.atMs > bestAt
      || (latest.atMs === bestAt && latest.seq > bestSeq)
      || (latest.atMs === bestAt && latest.seq === bestSeq && (!bestRoot || root < bestRoot))) {
      bestAt = latest.atMs;
      bestSeq = latest.seq;
      bestRoot = root;
    }
  }
  return bestRoot;
}

export interface FollowActiveResolution {
  rootMessageId: string | undefined;
  source: 'retained' | 'active' | 'kept' | 'fresh' | 'unknown';
}

export type ListFollowActiveCandidates = (chatId: string) => Iterable<FollowActiveCandidate>;

/** Resolve where a follow-active task should land right now. Never throws. */
export function resolveFollowActiveRoot(
  task: Pick<ScheduledTask, 'chatId' | 'rootMessageId'> & { id?: string; larkAppId?: string },
  listCandidates: ListFollowActiveCandidates = sessionStore.findActiveThreadSessionsByChat,
): FollowActiveResolution {
  let candidates: FollowActiveCandidate[];
  try {
    candidates = Array.from(listCandidates(task.chatId));
    if (task.larkAppId) {
      // Never cross app boundaries when matching candidate roots for follow-active.
      candidates = candidates.filter(c => !c.larkAppId || c.larkAppId === task.larkAppId);
    }
  } catch (err) {
    logger.warn(`[scheduler] follow-active lookup failed for chat ${task.chatId}: ${err instanceof Error ? err.message : String(err)}`);
    return { rootMessageId: task.rootMessageId, source: 'unknown' };
  }
  const excludeTaskKey = task.id ? followActiveTaskCausalKey({ id: task.id, larkAppId: task.larkAppId }) : undefined;
  if (isTopicHumanHeld(task.chatId, task.rootMessageId, candidates, excludeTaskKey)) {
    return { rootMessageId: task.rootMessageId, source: 'retained' };
  }
  const picked = pickMostRecentHumanTopic(task.chatId, candidates, excludeTaskKey);
  if (picked) return { rootMessageId: picked, source: 'active' };
  if (isTopicOpen(task.chatId, task.rootMessageId, candidates)) {
    return { rootMessageId: task.rootMessageId, source: 'kept' };
  }
  return { rootMessageId: undefined, source: 'fresh' };
}

export type PersistFollowActiveLanding = (
  id: string,
  rootMessageId: string,
  appId?: string,
  options?: { awaitSession?: boolean },
) => void;

const persistViaStore: PersistFollowActiveLanding = (id, rootMessageId, appId) => {
  scheduleStore.updateTask(id, { rootMessageId }, appId);
};

function isFollowActiveTopicTask(task: ScheduledTask): boolean {
  if (task.followActive !== true) return false;
  return task.executionPosition === undefined || task.executionPosition === 'topic';
}

/**
 * Fire-time hook. Returns the task to execute:
 *  - unchanged unless it is a follow-active topic task;
 *  - unchanged when its last landing point is retained (step 1), kept
 *    (step 3) or the lookup failed;
 *  - a copy carrying the human-active topic as rootMessageId (step 2), with
 *    that landing point persisted so the next fire starts from where this one
 *    actually landed;
 *  - a copy switched to `executionPosition: 'new-topic'` for THIS fire only
 *    (step 4). The stored task keeps 'topic' + followActive; the topic opened
 *    by the fire path is persisted via `recordFollowActiveFreshTopic` once its
 *    root message exists.
 * Tasks parked at top level / new-topic are left alone even if the flag is
 * still set.
 */
export function applyFollowActive(
  task: ScheduledTask,
  deps: { listCandidates?: ListFollowActiveCandidates; persist?: PersistFollowActiveLanding; persistRequired?: boolean } = {},
): ScheduledTask {
  if (!isFollowActiveTopicTask(task)) return task;
  const resolved = resolveFollowActiveRoot(task, deps.listCandidates);
  if (resolved.source === 'fresh') {
    logger.info(`[scheduler] Task "${task.name}" (${task.id}) follow-active: nothing open in ${task.chatId}; opening a fresh topic (last landing point ${task.rootMessageId ?? 'none'})`);
    return { ...task, executionPosition: 'new-topic', scope: 'chat' };
  }
  if (!resolved.rootMessageId || resolved.rootMessageId === task.rootMessageId) return task;
  const persist = deps.persist ?? persistViaStore;
  try {
    persist(task.id, resolved.rootMessageId, task.larkAppId);
  } catch (err) {
    if (deps.persistRequired) throw err;
    logger.warn(`[scheduler] follow-active: could not persist landing point for task ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  logger.info(`[scheduler] Task "${task.name}" (${task.id}) follow-active → ${resolved.rootMessageId} (was ${task.rootMessageId ?? 'none'})`);
  return { ...task, rootMessageId: resolved.rootMessageId, scope: 'thread' };
}

/** True when `applyFollowActive(before)` produced `after` via step 4. */
export function followActiveOpenedFreshTopic(before: ScheduledTask, after: ScheduledTask): boolean {
  return isFollowActiveTopicTask(before) && after !== before && after.executionPosition === 'new-topic';
}

/**
 * Step 4 completion: the fire path has posted the seed of the fresh topic and
 * knows its root. Persist it as the task's landing point so the next fire
 * stays there under step 3 (or step 1 once the person replies in it). By
 * default a failed persist only means the next fire re-resolves (and may open
 * one more topic). The daemon's protected runtime path sets `persistRequired`,
 * making the same failure stop the fire instead.
 */
export function recordFollowActiveFreshTopic(
  task: ScheduledTask,
  rootMessageId: string,
  persist: PersistFollowActiveLanding = persistViaStore,
  options: { persistRequired?: boolean } = {},
): void {
  try {
    persist(task.id, rootMessageId, task.larkAppId, { awaitSession: true });
    logger.info(`[scheduler] Task "${task.name}" (${task.id}) follow-active: fresh topic ${rootMessageId} is now the landing point`);
  } catch (err) {
    if (options.persistRequired) throw err;
    logger.warn(`[scheduler] follow-active: could not persist fresh topic ${rootMessageId} for task ${task.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
