/**
 * Host-only authority store for scheduled tasks.
 *
 * `schedules.json` remains a user-facing projection.  Once an app has been
 * enrolled here, this SQLite database is the only source of runnable task
 * definitions and mutable run state.  This prevents a sandbox that can update
 * its own projection from manufacturing, re-enabling or replaying authority.
 */
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { ScheduledTask } from '../types.js';
import type { TriggerUserAuthTool } from './trigger-user-auth.js';
import { computeInputHash } from '../utils/canonical-input-hash.js';
import { canonicalScheduleInput, canonicalScheduleInputV2, canonicalScheduleRequestInput, isRelativeScheduleExpression } from './schedule-store.js';
import { logger } from '../utils/logger.js';
import { normalizeScheduleResultDelivery } from '../core/schedule-result-targets.js';
import { absorbLegacyFailureStats } from './schedule-until-done.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { backgroundAuthorityKey, backgroundPeerBelongsToJob, type BackgroundExecutionRegistration } from '../core/background-execution-policy.js';
import { isManualScheduledTurn } from '../core/scheduled-turn-provenance.js';
import { cleanupBackgroundJobHome } from './bytedcli-home.js';
import { isAutoCompletedSchedule } from './schedule-until-done.js';
import { scheduledTaskRunAs } from '../core/schedule-run-as.js';
import { isTalkerScheduledTask } from '../core/schedule-talker.js';
import { isSchedulePersonalRunAuthorizationRevision, schedulePersonalRunAuthorizationTaskKey, type SchedulePersonalRunAuthorizationSnapshot,
  type SchedulePersonalRunAuthorizationUpdate, type SchedulePersonalRunActor } from '../core/schedule-personal-run-authorization.js';
import { reserveManagedDirectories } from './managed-directory-retention.js';
import { assertScheduleTaskGeneration } from '../core/schedule-task-generation.js';
import type { SessionScopeKind } from '../core/session-authority.js';

export type ScheduleAuthorityKind = 'legacy' | 'direct' | 'delegated';
export type ScheduleAuthorityState = 'active' | 'paused' | 'completed' | 'revoked';
export type ScheduleRuntimeRootRepairProvenance = 'authority' | 'json-import';
export type ScheduleRuntimeRootTransitionReason = 'task-materialize' | 'follow-active';

export interface ScheduleTaskScopeBinding {
  installationKey: string;
  tenantKey: string;
  spaceKey: string;
  managementScope: SessionScopeKind;
  fixedRootMessageId?: string | null;
  activeRunChatId?: string | null;
  activeRunRootMessageId?: string | null;
  activeRunId?: string | null;
  activeRunSessionId?: string | null;
  activeRunGeneration?: number | null;
  activeRunVersion: number;
  revokedActiveRunChatId?: string | null;
  revokedActiveRunRootMessageId?: string | null;
  revokedActiveRunId?: string | null;
  revokedActiveRunSessionId?: string | null;
  revokedActiveRunGeneration?: number | null;
}

export type SchedulePendingSidecarKind =
  | 'projection_upsert'
  | 'projection_remove'
  | 'precondition_cleanup'
  | 'log_cleanup'
  | 'removed_observer'
  | 'revoke_cleanup';

export interface SchedulePendingSidecar {
  appId: string;
  taskId: string;
  kind: SchedulePendingSidecarKind;
  task?: ScheduledTask;
  attempts: number;
  lastError?: string;
  idempotencyKey?: string;
  updatedAt: string;
}

export interface ScheduleMutationAuditEntry {
  sessionId?: string;
  turnId?: string;
  dispatchAttempt?: number;
  workerGeneration?: number;
  action?: string;
}

export interface ScheduleDirectCreateAudit {
  turnId?: string;
  dispatchAttempt?: number;
  sourceMessageId?: string;
  sourceSessionId?: string;
  targetGeneration?: number;
  installationKey?: string;
  tenantKey?: string;
  spaceKey?: string;
  managementScope?: SessionScopeKind;
  fixedRootMessageId?: string | null;
}

export interface ScheduleDirectCreateResult {
  task: ScheduledTask;
  replay: boolean;
}

export interface ScheduleRuntimeRootTransition {
  reason: ScheduleRuntimeRootTransitionReason;
  state: 'pending' | 'awaiting-session';
  awaitSession: boolean;
  beforeRootMessageId?: string;
  afterRootMessageId: string;
  beforeCanonicalInputHash: string;
  afterCanonicalInputHash: string;
  taskCreatedAt: string;
  preconditionRef?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PendingScheduleRuntimeRootTransition {
  transition: ScheduleRuntimeRootTransition;
  beforeTask: ScheduledTask;
  afterTask: ScheduledTask;
}

export interface DelegatedScheduleControl {
  openId: string;
  unionId: string;
  credentialOpenId?: string;
  runScopes?: readonly TriggerUserAuthTool[];
  selfManage?: boolean;
}

export interface ScheduleAuthorityRecord {
  kind: ScheduleAuthorityKind;
  state: ScheduleAuthorityState;
  task: ScheduledTask;
  controlOpenId?: string;
  controlUnionId?: string;
  credentialOpenId?: string;
  /** A new consent generation cannot revive an older in-flight request. */
  personalRunAuthorizationRevision?: string;
  /** Raw persisted grant state, kept separate from the derived runnable scopes
   * so legacy ineligible rows still expose a revocation path. */
  personalRunAuthorizationStoredEnabled?: boolean;
  runScopes: readonly TriggerUserAuthTool[];
  selfManage: boolean;
  grantId?: string;
  requestHash?: string;
  sourceMessageId?: string;
  sourceSessionId?: string;
  targetTurnId?: string;
  targetGeneration?: number;
  /** Durable origin of the authority row. Optional only for structural test
   * fixtures; real SQLite reads always populate it. JSON imports must never
   * acquire the legacy-authoritative root-repair privilege on a later boot. */
  runtimeRootRepairProvenance?: ScheduleRuntimeRootRepairProvenance;
  /** Companion scope metadata persisted atomically with the authority row. */
  scopeBinding?: ScheduleTaskScopeBinding;
  /** True when a subsequent definition edit invalidated any legacy delegated grant. */
  delegationInvalidated?: boolean;
}

/** Why a scheduled run found no usable identity (claim card wording). */
export type ScheduleIdentityGapReason = 'no_creator' | 'creator_revoked' | 'claimant_revoked' | 'hosted_unregistered';

/** The single claim card kept per task (see core/schedule-identity-claim). */
export interface ScheduleClaimCardRecord {
  appId: string;
  taskId: string;
  messageId: string;
  chatId: string;
  /** `pending` = still asking for a claimant; `claimed` = last rendered with a
   *  claimant; `resolved` = the creator regained access before anyone claimed.
   *  Only a pending card is refreshed in place on later fires. */
  status: 'pending' | 'claimed' | 'resolved';
  reason?: ScheduleIdentityGapReason;
  /** Scheduled turn that last refreshed the card: a re-publication of the same
   *  turn (restore, identity-model replay) must not count as another fire. */
  lastTurnId?: string;
  lastFiredAt?: string;
  createdAt: string;
  updatedAt: string;
}

const CLAIM_CARD_REASONS: readonly ScheduleIdentityGapReason[] = ['no_creator', 'creator_revoked', 'claimant_revoked', 'hosted_unregistered'];

export const scheduleAuthorityDbPath = (dataDir: string): string =>
  join(dataDir, 'schedule-authority.sqlite');

let beforeCommitTestHook: (() => void) | undefined;
export function __setScheduleAuthorityBeforeCommitTestHook(hook?: () => void): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('schedule authority hook is test-only');
  beforeCommitTestHook = hook;
}

function taskHash(task: ScheduledTask): string {
  return computeInputHash(canonicalScheduleInput(task));
}

function taskHashV2(task: ScheduledTask): string {
  return computeInputHash(canonicalScheduleInputV2(task));
}

function taskRequestHash(task: ScheduledTask): string {
  return computeInputHash(canonicalScheduleRequestInput(task));
}

function stateFor(task: ScheduledTask): ScheduleAuthorityState {
  if (!task.enabled) return task.disabledReason === 'once_completed' ? 'completed' : 'paused';
  return 'active';
}

function parseTask(raw: unknown, expectedAppId?: string): ScheduledTask {
  if (typeof raw !== 'string') throw new Error('schedule_authority_corrupt_task');
  let task: ScheduledTask;
  try { task = JSON.parse(raw) as ScheduledTask; }
  catch { throw new Error('schedule_authority_corrupt_task'); }
  if (!task || typeof task !== 'object' || typeof task.id !== 'string'
    || typeof task.chatId !== 'string'
    || (task.larkAppId !== undefined && typeof task.larkAppId !== 'string')) {
    throw new Error('schedule_authority_corrupt_task');
  }
  if (expectedAppId && task.larkAppId !== undefined && task.larkAppId !== expectedAppId) {
    throw new Error('schedule_authority_app_mismatch');
  }
  // #2334 persisted the failure counter top-level in task_json; the ledger is
  // the only counter now. Absorb on read (max wins, idempotent) so an upgrade
  // never resets an in-flight streak; the next settlement persists the folded
  // ledger back. `failureAlertSent` stays top-level (still the admin watermark).
  const legacyRaw = task as ScheduledTask & { consecutiveFailures?: unknown };
  const runStats = absorbLegacyFailureStats(task.runStats, legacyRaw.consecutiveFailures);
  if (runStats) {
    delete legacyRaw.consecutiveFailures;
    task = { ...task, runStats };
  }
  return task;
}

const AUTHORITY_TASK_COLUMNS = [
  'schema_version', 'app_id', 'task_id', 'kind', 'state', 'task_json', 'canonical_hash',
  'root_repair_provenance', 'control_open_id', 'control_union_id', 'credential_open_id', 'run_scopes_json',
  'self_manage', 'grant_id', 'request_hash', 'source_message_id', 'source_session_id',
  'target_turn_id', 'target_generation', 'created_at', 'updated_at',
] as const;

function createAuthorityTasksTableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
      schema_version INTEGER NOT NULL CHECK(schema_version = 1),
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('legacy','direct','delegated')),
      state TEXT NOT NULL CHECK(state IN ('active','paused','completed','revoked')),
      task_json TEXT NOT NULL,
      canonical_hash TEXT NOT NULL,
      root_repair_provenance TEXT NOT NULL DEFAULT 'authority'
        CHECK(root_repair_provenance IN ('authority','json-import')),
      control_open_id TEXT,
      control_union_id TEXT,
      credential_open_id TEXT,
      run_scopes_json TEXT NOT NULL DEFAULT '[]',
      self_manage INTEGER NOT NULL DEFAULT 0 CHECK(self_manage IN (0,1)),
      grant_id TEXT,
      request_hash TEXT,
      source_message_id TEXT,
      source_session_id TEXT,
      target_turn_id TEXT,
      target_generation INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id),
      UNIQUE (grant_id, request_hash)
    );
  `;
}

function authorityTasksTableSql(db: DatabaseSyncLike): string {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_authority_tasks'
  `).get() as { sql?: unknown } | undefined;
  if (typeof row?.sql !== 'string') throw new Error('schedule_authority_schema_missing');
  return row.sql;
}

function hasLegacySingleGrantUnique(db: DatabaseSyncLike): boolean {
  const normalized = authorityTasksTableSql(db).replace(/\s+/g, ' ').toLowerCase();
  return /unique\s*\(\s*grant_id\s*\)/.test(normalized);
}

/** SQLite cannot ALTER a table-level UNIQUE constraint. Early builds used
 * UNIQUE(grant_id), which makes a live turn's second distinct request fail.
 * Called inside the schema transaction, after additive columns are backfilled. */
function migrateLegacyGrantUnique(db: DatabaseSyncLike): void {
  if (!hasLegacySingleGrantUnique(db)) return;
  const replacement = 'schedule_authority_tasks_grant_v2';
  const columns = AUTHORITY_TASK_COLUMNS.join(', ');
  const occupied = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?
  `).get(replacement);
  if (occupied) throw new Error('schedule_authority_migration_table_conflict');
  db.exec(createAuthorityTasksTableSql(replacement));
  db.exec(`INSERT INTO ${replacement} (${columns}) SELECT ${columns} FROM schedule_authority_tasks;`);
  db.exec('DROP TABLE schedule_authority_tasks;');
  db.exec(`ALTER TABLE ${replacement} RENAME TO schedule_authority_tasks;`);
}

function createRuntimeRootTransitionsTableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('task-materialize','follow-active')),
      state TEXT NOT NULL CHECK(state IN ('pending','awaiting-session')),
      await_session INTEGER NOT NULL DEFAULT 0 CHECK(await_session IN (0,1)),
      before_root TEXT,
      after_root TEXT NOT NULL,
      before_canonical_hash TEXT NOT NULL,
      after_canonical_hash TEXT NOT NULL,
      task_created_at TEXT NOT NULL,
      precondition_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id)
    );
  `;
}

/** Rebuild the pending-only v1 transition table. ADD COLUMN alone cannot relax
 * its CHECK(state='pending'), and every gate reads await_session. Old rows are
 * deliberately replayed from pending with no session-wait privilege. */
function migrateRuntimeRootTransitions(db: DatabaseSyncLike): void {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_runtime_root_transitions'
  `).get() as { sql?: unknown } | undefined;
  if (!row) {
    db.exec(createRuntimeRootTransitionsTableSql('schedule_runtime_root_transitions', true));
    return;
  }
  if (typeof row.sql !== 'string') throw new Error('schedule_runtime_root_transition_schema_missing');
  const columns = new Set((db.prepare('PRAGMA table_info(schedule_runtime_root_transitions)').all() as Array<{
    name?: unknown;
  }>).flatMap(column => typeof column.name === 'string' ? [column.name] : []));
  if (columns.has('await_session') && row.sql.includes("'awaiting-session'")) return;

  const replacement = 'schedule_runtime_root_transitions_v2';
  const occupied = db.prepare(`
    SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?
  `).get(replacement);
  if (occupied) throw new Error('schedule_runtime_root_transition_migration_conflict');
  db.exec(createRuntimeRootTransitionsTableSql(replacement));
  db.exec(`
    INSERT INTO ${replacement}
      (app_id, task_id, reason, state, await_session, before_root, after_root,
       before_canonical_hash, after_canonical_hash, task_created_at,
       precondition_ref, created_at, updated_at)
    SELECT app_id, task_id, reason, 'pending', 0, before_root, after_root,
           before_canonical_hash, after_canonical_hash, task_created_at,
           precondition_ref, created_at, updated_at
    FROM schedule_runtime_root_transitions;
  `);
  db.exec('DROP TABLE schedule_runtime_root_transitions;');
  db.exec(`ALTER TABLE ${replacement} RENAME TO schedule_runtime_root_transitions;`);
}


function createPendingSidecarsTableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN (
        'projection_upsert','projection_remove',
        'precondition_cleanup','log_cleanup','removed_observer',
        'revoke_cleanup'
      )),
      payload_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      idempotency_key TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id, kind)
    );
  `;
}

function splitLegacyRevokeCleanupRows(db: DatabaseSyncLike, appId?: string, taskId?: string): number {
  const where = appId && taskId
    ? `WHERE kind = 'revoke_cleanup' AND app_id = ? AND task_id = ?`
    : appId
      ? `WHERE kind = 'revoke_cleanup' AND app_id = ?`
      : `WHERE kind = 'revoke_cleanup'`;
  const params = appId && taskId ? [appId, taskId] : appId ? [appId] : [];
  const legacy = db.prepare(`SELECT COUNT(*) AS n FROM schedule_pending_sidecars ${where}`).get(...params) as { n?: number } | undefined;
  if (!legacy || Number(legacy.n ?? 0) === 0) return 0;
  for (const step of ['precondition_cleanup', 'log_cleanup', 'removed_observer'] as const) {
    const idempExpr = step === 'removed_observer'
      ? `COALESCE(idempotency_key, app_id || ':' || task_id || ':' || updated_at)`
      : `NULL`;
    db.prepare(`
      INSERT OR IGNORE INTO schedule_pending_sidecars
        (app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at)
      SELECT app_id, task_id, '${step}', payload_json, attempts, last_error, ${idempExpr}, updated_at
      FROM schedule_pending_sidecars
      ${where}
    `).run(...params);
  }
  db.prepare(`DELETE FROM schedule_pending_sidecars ${where}`).run(...params);
  return Number(legacy.n ?? 0);
}

function migratePendingSidecars(db: DatabaseSyncLike): void {
  const row = db.prepare(`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_pending_sidecars'
  `).get() as { sql?: unknown } | undefined;
  if (!row) {
    db.exec(createPendingSidecarsTableSql('schedule_pending_sidecars', true));
    return;
  }
  if (!(typeof row.sql === 'string' && row.sql.includes("'removed_observer'"))) {
    const replacement = 'schedule_pending_sidecars_v2';
    const occupied = db.prepare(`
      SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?
    `).get(replacement);
    if (occupied) throw new Error('schedule_pending_sidecars_migration_conflict');
    const oldCols = new Set((db.prepare('PRAGMA table_info(schedule_pending_sidecars)').all() as Array<{ name?: unknown }>)
      .flatMap(c => typeof c.name === 'string' ? [c.name] : []));
    const idempCol = oldCols.has('idempotency_key') ? 'idempotency_key' : 'NULL';
    db.exec(createPendingSidecarsTableSql(replacement));
    db.exec(`
      INSERT OR IGNORE INTO ${replacement} (app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at)
      SELECT app_id, task_id, kind, payload_json, attempts, last_error, ${idempCol}, updated_at
      FROM schedule_pending_sidecars
      WHERE kind != 'revoke_cleanup';
    `);
    for (const step of ['precondition_cleanup', 'log_cleanup', 'removed_observer'] as const) {
      const idempExpr = step === 'removed_observer'
        ? `COALESCE(${idempCol}, app_id || ':' || task_id || ':' || updated_at)`
        : 'NULL';
      db.exec(`
        INSERT OR IGNORE INTO ${replacement} (app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at)
        SELECT app_id, task_id, '${step}', payload_json, attempts, last_error, ${idempExpr}, updated_at
        FROM schedule_pending_sidecars
        WHERE kind = 'revoke_cleanup';
      `);
    }
    db.exec('DROP TABLE schedule_pending_sidecars;');
    db.exec(`ALTER TABLE ${replacement} RENAME TO schedule_pending_sidecars;`);
  }
  const cols = new Set((db.prepare('PRAGMA table_info(schedule_pending_sidecars)').all() as Array<{ name?: unknown }>)
    .flatMap(c => typeof c.name === 'string' ? [c.name] : []));
  if (!cols.has('idempotency_key')) {
    db.exec('ALTER TABLE schedule_pending_sidecars ADD COLUMN idempotency_key TEXT;');
  }
  // Always split any legacy revoke_cleanup rows even when the schema was already upgraded
  // (e.g. after rolling back through an intermediate build that inserted revoke_cleanup).
  splitLegacyRevokeCleanupRows(db);
  db.exec(`
    UPDATE schedule_pending_sidecars
    SET idempotency_key = app_id || ':' || task_id || ':' || updated_at
    WHERE kind = 'removed_observer' AND idempotency_key IS NULL;
  `);
}

export class ScheduleAuthorityStore {
  private readonly quarantinedByApp = new Map<string, Map<string, string>>();
  private constructor(private readonly db: DatabaseSyncLike) {}

  static open(dataDir: string): ScheduleAuthorityStore {
    const path = scheduleAuthorityDbPath(dataDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = openDatabaseSyncOrThrow(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      // Inspect and migrate under the same write lock. Otherwise parallel
      // openers can both observe a missing column and attempt the same ALTER.
      db.exec('BEGIN IMMEDIATE;');
      db.exec(`CREATE TABLE IF NOT EXISTS schedule_background_executions (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, session_id TEXT NOT NULL,
        task_id TEXT NOT NULL, registration_json TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS background_execution_session
        ON schedule_background_executions(app_id, session_id);`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_authority_apps (
          app_id TEXT PRIMARY KEY,
          initialized_at TEXT NOT NULL
        );
      ` + createAuthorityTasksTableSql('schedule_authority_tasks', true));
      db.exec(`CREATE TABLE IF NOT EXISTS schedule_personal_run_authorizations (
        app_id TEXT NOT NULL, task_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision TEXT NOT NULL,
        actor_open_id TEXT NOT NULL, actor_union_id TEXT NOT NULL,
        task_key TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (app_id, task_id)
      );
      CREATE TABLE IF NOT EXISTS schedule_personal_run_authorization_audit (
        revision TEXT PRIMARY KEY, app_id TEXT NOT NULL, task_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('grant','revoke','invalidate')),
        operator_union_id TEXT, task_key TEXT NOT NULL, created_at TEXT NOT NULL
      );`);
      const columns = new Set((db.prepare('PRAGMA table_info(schedule_authority_tasks)').all() as Array<{
        name?: unknown;
      }>).flatMap(row => typeof row.name === 'string' ? [row.name] : []));
      if (!columns.has('credential_open_id')) {
        db.exec('ALTER TABLE schedule_authority_tasks ADD COLUMN credential_open_id TEXT;');
      }
      if (!columns.has('self_manage')) {
        db.exec('ALTER TABLE schedule_authority_tasks ADD COLUMN self_manage INTEGER NOT NULL DEFAULT 0;');
      }
      if (!columns.has('root_repair_provenance')) {
        // The additive default only describes NEW direct/delegated rows. Every
        // pre-existing legacy row originally crossed the JSON trust boundary,
        // including one imported by an older build, so it must not inherit the
        // forward-repair privilege merely because this column was absent.
        db.exec(`ALTER TABLE schedule_authority_tasks ADD COLUMN root_repair_provenance
          TEXT NOT NULL DEFAULT 'authority'
          CHECK(root_repair_provenance IN ('authority','json-import'));`);
      }
      db.exec(`UPDATE schedule_authority_tasks
        SET root_repair_provenance = 'json-import' WHERE kind = 'legacy';`);
      migrateLegacyGrantUnique(db);
      migrateRuntimeRootTransitions(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_identity_claim_cards (
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending','claimed','resolved')),
          reason TEXT,
          last_turn_id TEXT,
          last_fired_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS schedule_task_scopes (
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          installation_key TEXT NOT NULL,
          tenant_key TEXT NOT NULL,
          space_key TEXT NOT NULL,
          management_scope TEXT NOT NULL,
          fixed_root_message_id TEXT,
          active_run_chat_id TEXT,
          active_run_root_message_id TEXT,
          active_run_id TEXT,
          active_run_session_id TEXT,
          active_run_generation INTEGER,
          active_run_version INTEGER NOT NULL DEFAULT 0,
          revoked_active_run_chat_id TEXT,
          revoked_active_run_root_message_id TEXT,
          revoked_active_run_id TEXT,
          revoked_active_run_session_id TEXT,
          revoked_active_run_generation INTEGER,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS schedule_task_definition_hashes (
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          canonical_version INTEGER NOT NULL CHECK(canonical_version >= 2),
          base_v1_hash TEXT,
          base_v1_updated_at TEXT,
          canonical_hash TEXT NOT NULL,
          v1_pending_upgrade INTEGER NOT NULL DEFAULT 0 CHECK(v1_pending_upgrade IN (0,1)),
          pending_v1_task_json TEXT,
          pending_v1_hash TEXT,
          pending_v1_updated_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS schedule_create_request_definitions (
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS schedule_revoked_delegation_versions (
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          revoked_version INTEGER NOT NULL,
          revoked_at TEXT NOT NULL,
          PRIMARY KEY (app_id, task_id)
        );
        CREATE TABLE IF NOT EXISTS schedule_mutation_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          app_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          session_id TEXT,
          execution_turn_id TEXT,
          execution_attempt INTEGER,
          worker_generation INTEGER,
          action TEXT NOT NULL,
          before_hash TEXT,
          after_hash TEXT,
          outcome TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      migratePendingSidecars(db);
      const scopeColumns = new Set((db.prepare('PRAGMA table_info(schedule_task_scopes)').all() as Array<{
        name?: unknown;
      }>).flatMap(row => typeof row.name === 'string' ? [row.name] : []));
      if (!scopeColumns.has('active_run_session_id')) {
        db.exec('ALTER TABLE schedule_task_scopes ADD COLUMN active_run_session_id TEXT;');
      }
      if (!scopeColumns.has('active_run_generation')) {
        db.exec('ALTER TABLE schedule_task_scopes ADD COLUMN active_run_generation INTEGER;');
      }
      for (const col of [
        'revoked_active_run_chat_id TEXT',
        'revoked_active_run_root_message_id TEXT',
        'revoked_active_run_id TEXT',
        'revoked_active_run_session_id TEXT',
        'revoked_active_run_generation INTEGER',
      ]) {
        const colName = col.split(' ')[0]!;
        if (!scopeColumns.has(colName)) {
          db.exec(`ALTER TABLE schedule_task_scopes ADD COLUMN ${col};`);
        }
      }
      const defHashColumns = new Set((db.prepare('PRAGMA table_info(schedule_task_definition_hashes)').all() as Array<{
        name?: unknown;
      }>).flatMap(row => typeof row.name === 'string' ? [row.name] : []));
      if (!defHashColumns.has('base_v1_hash')) {
        db.exec('ALTER TABLE schedule_task_definition_hashes ADD COLUMN base_v1_hash TEXT;');
      }
      if (!defHashColumns.has('base_v1_updated_at')) {
        db.exec('ALTER TABLE schedule_task_definition_hashes ADD COLUMN base_v1_updated_at TEXT;');
      }
      if (!defHashColumns.has('v1_pending_upgrade')) {
        db.exec('ALTER TABLE schedule_task_definition_hashes ADD COLUMN v1_pending_upgrade INTEGER NOT NULL DEFAULT 0;');
      }
      if (!defHashColumns.has('pending_v1_task_json')) {
        db.exec('ALTER TABLE schedule_task_definition_hashes ADD COLUMN pending_v1_task_json TEXT;');
      }
      if (!defHashColumns.has('pending_v1_hash')) {
        db.exec('ALTER TABLE schedule_task_definition_hashes ADD COLUMN pending_v1_hash TEXT;');
      }
      if (!defHashColumns.has('pending_v1_updated_at')) {
        db.exec('ALTER TABLE schedule_task_definition_hashes ADD COLUMN pending_v1_updated_at TEXT;');
      }
      // Legacy v1_pending_upgrade=1 rows created before the 3 snapshot columns existed
      // have all three columns NULL. Safely clear ONLY rows whose v1 hash is valid AND
      // whose v2 definition hash still matches exactly (pure bookkeeping or revoked).
      const nullSnapshotPendingRows = db.prepare(`
        SELECT t.app_id, t.task_id, t.task_json, t.canonical_hash, t.updated_at, h.canonical_version, h.canonical_hash AS v2_hash
        FROM schedule_task_definition_hashes h
        JOIN schedule_authority_tasks t ON t.app_id = h.app_id AND t.task_id = h.task_id
        WHERE h.v1_pending_upgrade = 1
          AND h.pending_v1_task_json IS NULL
          AND h.pending_v1_hash IS NULL
          AND h.pending_v1_updated_at IS NULL
      `).all() as Array<{
        app_id: unknown;
        task_id: unknown;
        task_json: unknown;
        canonical_hash: unknown;
        updated_at: unknown;
        canonical_version: unknown;
        v2_hash: unknown;
      }>;
      if (nullSnapshotPendingRows.length > 0) {
        const clearPending = db.prepare(`
          UPDATE schedule_task_definition_hashes
          SET base_v1_hash = ?,
              base_v1_updated_at = ?,
              v1_pending_upgrade = 0,
              updated_at = ?
          WHERE app_id = ? AND task_id = ?
            AND v1_pending_upgrade = 1
            AND pending_v1_task_json IS NULL
            AND pending_v1_hash IS NULL
            AND pending_v1_updated_at IS NULL
            AND canonical_version = 2
            AND canonical_hash = ?
        `);
        const upgradeNow = new Date().toISOString();
        for (const pending of nullSnapshotPendingRows) {
          if (pending.canonical_version !== 2) continue;
          const pAppId = String(pending.app_id);
          const pTaskId = String(pending.task_id);
          try {
            const parsed = parseTask(pending.task_json, pAppId);
            const v1Hash = String(pending.canonical_hash);
            if (v1Hash !== taskHash(parsed)) continue;
            const currentV2 = taskHashV2(parsed);
            if (String(pending.v2_hash) !== currentV2) continue;
            const pUpdatedAt = typeof pending.updated_at === 'string' ? pending.updated_at : upgradeNow;
            clearPending.run(v1Hash, pUpdatedAt, upgradeNow, pAppId, pTaskId, currentV2);
          } catch {
            // Leave unverified legacy rows flagged so single-row isolation catches them.
          }
        }
      }
      // Compatibility rollback fence: v1 updateTask always sets updated_at in its
      // UPDATE statement (including messageTrigger-only edits), whereas raw
      // task_json tampering does not. Freeze NEW.task_json / NEW.canonical_hash /
      // NEW.updated_at inside the trigger so v2 only trusts the exact row written
      // by that v1 transaction, never a later out-of-band edit.
      db.exec(`
        DROP TRIGGER IF EXISTS schedule_authority_tasks_v1_write_marker;
        CREATE TRIGGER schedule_authority_tasks_v1_write_marker
        AFTER UPDATE OF updated_at ON schedule_authority_tasks
        BEGIN
          UPDATE schedule_task_definition_hashes
          SET v1_pending_upgrade = 1,
              pending_v1_task_json = NEW.task_json,
              pending_v1_hash = NEW.canonical_hash,
              pending_v1_updated_at = NEW.updated_at
          WHERE app_id = NEW.app_id AND task_id = NEW.task_id;
        END;
      `);
      db.exec('COMMIT;');
      return new ScheduleAuthorityStore(db);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* no transaction or already rolled back */ }
      try { db.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
  }

  close(): void { this.db.close(); }

  /** One-time trusted migration. Unknown JSON rows after this marker exists are
   * never auto-classified as legacy. */
  initializeApp(appId: string, existing: readonly ScheduledTask[]): void {
    if (this.isInitialized(appId)) return;
    // Validate the complete migration inventory before opening the transaction.
    // In particular, a marker must never be committed for rows that the
    // authoritative read path cannot subsequently parse. Legacy ownerless rows
    // are valid for the primary daemon, but an explicit different app id is not.
    const validated = existing.map(task => parseTask(JSON.stringify(task), appId));
    // Bulk publication of tasks that previously existed only in the JSON
    // projection: register their managed references for the whole commit so a
    // collection begun during startup cannot retire a backfilled version.
    const releaseInit = reserveManagedDirectories(validated);
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      const initialized = this.db.prepare(
        'SELECT 1 AS present FROM schedule_authority_apps WHERE app_id = ?',
      ).get(appId) as { present?: number } | undefined;
      if (!initialized) {
        const now = new Date().toISOString();
        const insert = this.db.prepare(`
          INSERT INTO schedule_authority_tasks
            (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
             root_repair_provenance, control_open_id, control_union_id, run_scopes_json, created_at, updated_at)
          VALUES (1, ?, ?, 'legacy', ?, ?, ?, 'json-import', ?, ?, '[]', ?, ?)
        `);
        for (const task of validated) {
          const hashV1 = taskHash(task);
          insert.run(
            appId, task.id, stateFor(task), JSON.stringify(task), hashV1,
            task.ownerOpenId ?? null, task.ownerUnionId ?? null, now, now,
          );
          this.upsertDefinitionHashV2(appId, task.id, hashV1, taskHashV2(task), now, now);
        }
        this.db.prepare(
          'INSERT INTO schedule_authority_apps (app_id, initialized_at) VALUES (?, ?)',
        ).run(appId, now);
      }
      this.db.exec('COMMIT;');
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      releaseInit();
    }
  }

  isInitialized(appId: string): boolean {
    return !!this.db.prepare(
      'SELECT 1 AS present FROM schedule_authority_apps WHERE app_id = ?',
    ).get(appId);
  }

  listTasks(appId: string): ScheduledTask[] {
    return this.listRecords(appId).map(record => record.task);
  }

  listQuarantinedTasks(appId: string): Array<{ taskId: string; error: string }> {
    const map = this.quarantinedByApp.get(appId);
    if (!map) return [];
    return [...map.entries()].map(([taskId, error]) => ({ taskId, error }));
  }

  listRecords(appId: string): ScheduleAuthorityRecord[] {
    const rows = this.db.prepare(`
      SELECT task_id FROM schedule_authority_tasks
      WHERE app_id = ? AND state != 'revoked' ORDER BY created_at ASC, task_id ASC
    `).all(appId) as Array<{ task_id: unknown }>;
    const records: ScheduleAuthorityRecord[] = [];
    const quarantined = new Map<string, string>();
    for (const row of rows) {
      const taskId = String(row.task_id);
      try {
        const record = this.getRecord(appId, taskId);
        if (record) records.push(record);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        quarantined.set(taskId, detail);
        logger.warn(`[schedule-authority] Isolating corrupt task ${taskId} in app ${appId}: ${detail}`);
      }
    }
    if (quarantined.size > 0) this.quarantinedByApp.set(appId, quarantined);
    else this.quarantinedByApp.delete(appId);
    return records;
  }

  getRecord(appId: string, taskId: string): ScheduleAuthorityRecord | undefined {
    const row = this.db.prepare(`
      SELECT schema_version, kind, state, task_json, canonical_hash, root_repair_provenance,
             control_open_id, control_union_id,
             credential_open_id, run_scopes_json, self_manage, grant_id, request_hash, source_message_id,
             source_session_id, target_turn_id, target_generation, updated_at
      FROM schedule_authority_tasks WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    if (row.schema_version !== 1) throw new Error('schedule_authority_schema_mismatch');
    let runScopes: unknown;
    try { runScopes = JSON.parse(String(row.run_scopes_json)); }
    catch { throw new Error('schedule_authority_run_scopes_corrupt'); }
    if (!Array.isArray(runScopes)
      || runScopes.some(scope => scope !== 'bytedcli')
      || new Set(runScopes).size !== runScopes.length) {
      throw new Error('schedule_authority_run_scopes_unsupported');
    }
    if (row.self_manage !== 0 && row.self_manage !== 1) {
      throw new Error('schedule_authority_self_manage_corrupt');
    }
    if (row.root_repair_provenance !== 'authority' && row.root_repair_provenance !== 'json-import') {
      throw new Error('schedule_authority_root_repair_provenance_corrupt');
    }
    const task = parseTask(row.task_json, appId);
    if (String(row.canonical_hash) !== taskHash(task)) {
      throw new Error('schedule_authority_canonical_mismatch');
    }
    const v2HashRow = this.db.prepare(`
      SELECT canonical_version, base_v1_hash, base_v1_updated_at, canonical_hash,
             v1_pending_upgrade, pending_v1_task_json, pending_v1_hash, pending_v1_updated_at, updated_at
      FROM schedule_task_definition_hashes
      WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as {
      canonical_version?: unknown;
      base_v1_hash?: unknown;
      base_v1_updated_at?: unknown;
      canonical_hash?: unknown;
      v1_pending_upgrade?: unknown;
      pending_v1_task_json?: unknown;
      pending_v1_hash?: unknown;
      pending_v1_updated_at?: unknown;
      updated_at?: unknown;
    } | undefined;
    const rowUpdatedAt = typeof row.updated_at === 'string' ? row.updated_at : new Date().toISOString();
    const rowV1Hash = String(row.canonical_hash);
    const rowTaskJson = String(row.task_json);
    const currentHashV2 = taskHashV2(task);
    if (!v2HashRow) {
      // Legacy v1 row verified against canonical_hash: backfill its v2 baseline
      // immediately so future messageTrigger tampering cannot pass undetected.
      if (row.state !== 'revoked') {
        this.upsertDefinitionHashV2(appId, taskId, rowV1Hash, currentHashV2, rowUpdatedAt, new Date().toISOString());
      }
    } else if (v2HashRow.v1_pending_upgrade === 1) {
      // Controlled rollback write: accept when frozen snapshot matches the exact
      // row written by the trigger. For legacy pre-snapshot rows (all 3 snapshot
      // columns NULL), clear ONLY when v1 hash is intact and v2 definition hash
      // is unchanged (pure bookkeeping or revocation); never copy current JSON into
      // the snapshot columns or accept unverified definition changes.
      const hasAnySnapshot = v2HashRow.pending_v1_task_json !== null && v2HashRow.pending_v1_task_json !== undefined
        || v2HashRow.pending_v1_hash !== null && v2HashRow.pending_v1_hash !== undefined
        || v2HashRow.pending_v1_updated_at !== null && v2HashRow.pending_v1_updated_at !== undefined;
      if (!hasAnySnapshot) {
        if (v2HashRow.canonical_version !== 2 || String(v2HashRow.canonical_hash) !== currentHashV2) {
          throw new Error('schedule_authority_canonical_mismatch');
        }
        const upgradeNow = new Date().toISOString();
        this.db.prepare(`
          UPDATE schedule_task_definition_hashes
          SET base_v1_hash = ?,
              base_v1_updated_at = ?,
              v1_pending_upgrade = 0,
              updated_at = ?
          WHERE app_id = ? AND task_id = ?
            AND v1_pending_upgrade = 1
            AND pending_v1_task_json IS NULL
            AND pending_v1_hash IS NULL
            AND pending_v1_updated_at IS NULL
            AND canonical_version = 2
            AND canonical_hash = ?
        `).run(rowV1Hash, rowUpdatedAt, upgradeNow, appId, taskId, currentHashV2);
      } else {
        const pendingJson = typeof v2HashRow.pending_v1_task_json === 'string' ? v2HashRow.pending_v1_task_json : undefined;
        const pendingHash = typeof v2HashRow.pending_v1_hash === 'string' ? v2HashRow.pending_v1_hash : undefined;
        const pendingUpdated = typeof v2HashRow.pending_v1_updated_at === 'string' ? v2HashRow.pending_v1_updated_at : undefined;
        if (!pendingJson || !pendingHash || rowTaskJson !== pendingJson || rowV1Hash !== pendingHash
          || (pendingUpdated !== undefined && rowUpdatedAt !== pendingUpdated)) {
          throw new Error('schedule_authority_canonical_mismatch');
        }
        if (row.state !== 'revoked') {
          const upgradeNow = new Date().toISOString();
          const result = this.db.prepare(`
            UPDATE schedule_task_definition_hashes
            SET canonical_version = 2,
                base_v1_hash = ?,
                base_v1_updated_at = ?,
                canonical_hash = ?,
                v1_pending_upgrade = 0,
                pending_v1_task_json = NULL,
                pending_v1_hash = NULL,
                pending_v1_updated_at = NULL,
                updated_at = ?
            WHERE app_id = ? AND task_id = ?
              AND v1_pending_upgrade = 1
              AND pending_v1_task_json = ?
              AND pending_v1_hash = ?
              AND EXISTS (
                SELECT 1 FROM schedule_authority_tasks
                WHERE app_id = ? AND task_id = ?
                  AND task_json = ? AND canonical_hash = ? AND updated_at = ?
              )
          `).run(
            rowV1Hash, rowUpdatedAt, currentHashV2, upgradeNow,
            appId, taskId, pendingJson, pendingHash,
            appId, taskId, rowTaskJson, rowV1Hash, rowUpdatedAt,
          );
          if (Number(result.changes) !== 1) {
            const check = this.db.prepare(`
              SELECT canonical_version, canonical_hash, v1_pending_upgrade
              FROM schedule_task_definition_hashes WHERE app_id = ? AND task_id = ?
            `).get(appId, taskId) as { canonical_version?: unknown; canonical_hash?: unknown; v1_pending_upgrade?: unknown } | undefined;
            if (!check || check.v1_pending_upgrade !== 0 || check.canonical_version !== 2
              || String(check.canonical_hash) !== currentHashV2) {
              throw new Error('schedule_authority_canonical_mismatch');
            }
          }
        }
      }
    } else if (v2HashRow.canonical_version !== 2 || String(v2HashRow.canonical_hash) !== currentHashV2) {
      throw new Error('schedule_authority_canonical_mismatch');
    } else if (v2HashRow.base_v1_updated_at === null && row.state !== 'revoked') {
      this.upsertDefinitionHashV2(appId, taskId, rowV1Hash, currentHashV2, rowUpdatedAt, new Date().toISOString());
    }
    const scopeBinding = this.getScopeBinding(appId, taskId);
    const delegationInvalidated = this.isDelegationInvalidated(appId, taskId);
    const record: ScheduleAuthorityRecord = {
      kind: row.kind as ScheduleAuthorityKind,
      state: row.state as ScheduleAuthorityState,
      task,
      ...(typeof row.control_open_id === 'string' ? { controlOpenId: row.control_open_id } : {}),
      ...(typeof row.control_union_id === 'string' ? { controlUnionId: row.control_union_id } : {}),
      ...(typeof row.credential_open_id === 'string' ? { credentialOpenId: row.credential_open_id } : {}),
      runScopes: runScopes as TriggerUserAuthTool[],
      selfManage: row.self_manage === 1,
      runtimeRootRepairProvenance: row.root_repair_provenance,
      ...(scopeBinding ? { scopeBinding } : {}),
      ...(delegationInvalidated ? { delegationInvalidated: true } : {}),
      ...(typeof row.grant_id === 'string' ? { grantId: row.grant_id } : {}),
      ...(typeof row.request_hash === 'string' ? { requestHash: row.request_hash } : {}),
      ...(typeof row.source_message_id === 'string' ? { sourceMessageId: row.source_message_id } : {}),
      ...(typeof row.source_session_id === 'string' ? { sourceSessionId: row.source_session_id } : {}),
      ...(typeof row.target_turn_id === 'string' ? { targetTurnId: row.target_turn_id } : {}),
      ...(typeof row.target_generation === 'number' ? { targetGeneration: row.target_generation } : {}),
    };
    if (record.kind === 'delegated' && delegationInvalidated) {
      // Once an edit changes a legacy delegated task's definition, its old
      // delegated credentials and self-manage grant stay unbound forever — even
      // if a later edit restores the previous prompt text.
      record.runScopes = [];
      delete record.credentialOpenId;
      record.selfManage = false;
    }
    if (record.kind !== 'delegated') {
      const grant = this.readPersonalRunAuthorization(appId, taskId);
      // Direct/legacy authority cannot be manufactured through the JSON
      // projection or the delegated-task scope columns.
      record.runScopes = [];
      delete record.credentialOpenId;
      if (grant) {
        record.personalRunAuthorizationRevision = grant.revision;
        record.personalRunAuthorizationStoredEnabled = grant.enabled;
        const runAs = scheduledTaskRunAs(task, appId);
        if (grant.enabled && record.state !== 'revoked' && !isTalkerScheduledTask(task)
          && grant.taskKey === schedulePersonalRunAuthorizationTaskKey(task)
          && runAs?.larkAppId === appId && runAs.unionId === grant.unionId
          && runAs.openId === grant.openId) {
          record.runScopes = ['bytedcli'];
          record.credentialOpenId = grant.openId;
        }
      }
    }
    return record;
  }

  getScopeBinding(appId: string, taskId: string): ScheduleTaskScopeBinding | undefined {
    const row = this.db.prepare(`
      SELECT installation_key, tenant_key, space_key, management_scope, fixed_root_message_id,
             active_run_chat_id, active_run_root_message_id, active_run_id,
             active_run_session_id, active_run_generation, active_run_version,
             revoked_active_run_chat_id, revoked_active_run_root_message_id, revoked_active_run_id,
             revoked_active_run_session_id, revoked_active_run_generation
      FROM schedule_task_scopes WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    return {
      installationKey: String(row.installation_key),
      tenantKey: String(row.tenant_key),
      spaceKey: String(row.space_key),
      managementScope: String(row.management_scope) as SessionScopeKind,
      fixedRootMessageId: typeof row.fixed_root_message_id === 'string' ? row.fixed_root_message_id : null,
      activeRunChatId: typeof row.active_run_chat_id === 'string' ? row.active_run_chat_id : null,
      activeRunRootMessageId: typeof row.active_run_root_message_id === 'string' ? row.active_run_root_message_id : null,
      activeRunId: typeof row.active_run_id === 'string' ? row.active_run_id : null,
      activeRunSessionId: typeof row.active_run_session_id === 'string' ? row.active_run_session_id : null,
      activeRunGeneration: typeof row.active_run_generation === 'number' ? row.active_run_generation : null,
      activeRunVersion: Number(row.active_run_version ?? 0),
      revokedActiveRunChatId: typeof row.revoked_active_run_chat_id === 'string' ? row.revoked_active_run_chat_id : null,
      revokedActiveRunRootMessageId: typeof row.revoked_active_run_root_message_id === 'string' ? row.revoked_active_run_root_message_id : null,
      revokedActiveRunId: typeof row.revoked_active_run_id === 'string' ? row.revoked_active_run_id : null,
      revokedActiveRunSessionId: typeof row.revoked_active_run_session_id === 'string' ? row.revoked_active_run_session_id : null,
      revokedActiveRunGeneration: typeof row.revoked_active_run_generation === 'number' ? row.revoked_active_run_generation : null,
    };
  }

  private upsertDefinitionHashV2(
    appId: string,
    taskId: string,
    baseV1Hash: string,
    hashV2: string,
    baseV1UpdatedAt: string,
    now: string,
  ): void {
    this.db.prepare(`
      INSERT INTO schedule_task_definition_hashes
        (app_id, task_id, canonical_version, base_v1_hash, base_v1_updated_at, canonical_hash,
         v1_pending_upgrade, pending_v1_task_json, pending_v1_hash, pending_v1_updated_at, updated_at)
      VALUES (?, ?, 2, ?, ?, ?, 0, NULL, NULL, NULL, ?)
      ON CONFLICT(app_id, task_id) DO UPDATE SET
        canonical_version = 2,
        base_v1_hash = excluded.base_v1_hash,
        base_v1_updated_at = excluded.base_v1_updated_at,
        canonical_hash = excluded.canonical_hash,
        v1_pending_upgrade = 0,
        pending_v1_task_json = NULL,
        pending_v1_hash = NULL,
        pending_v1_updated_at = NULL,
        updated_at = excluded.updated_at
    `).run(appId, taskId, baseV1Hash, baseV1UpdatedAt, hashV2, now);
  }

  private enqueuePendingSidecarInTx(
    appId: string,
    taskId: string,
    kind: SchedulePendingSidecarKind,
    task: ScheduledTask | undefined,
    now: string,
    lastError?: string,
    idempotencyKey?: string,
  ): void {
    this.db.prepare(`
      INSERT INTO schedule_pending_sidecars (app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(app_id, task_id, kind) DO UPDATE SET
        payload_json = COALESCE(excluded.payload_json, schedule_pending_sidecars.payload_json),
        last_error = COALESCE(excluded.last_error, schedule_pending_sidecars.last_error),
        idempotency_key = COALESCE(schedule_pending_sidecars.idempotency_key, excluded.idempotency_key),
        updated_at = excluded.updated_at
    `).run(appId, taskId, kind, task ? JSON.stringify(task) : null, lastError ?? null, idempotencyKey ?? null, now);
  }

  splitLegacyRevokeCleanup(appId: string, taskId?: string): number {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const count = splitLegacyRevokeCleanupRows(this.db, appId, taskId);
      this.db.exec('COMMIT;');
      return count;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    }
  }

  enqueuePendingSidecar(
    appId: string,
    taskId: string,
    kind: SchedulePendingSidecarKind,
    task?: ScheduledTask,
    lastError?: unknown,
  ): void {
    const errText = lastError === undefined ? undefined : (lastError instanceof Error ? lastError.message : String(lastError));
    this.enqueuePendingSidecarInTx(appId, taskId, kind, task, new Date().toISOString(), errText);
  }

  recordPendingSidecarFailure(appId: string, taskId: string, kind: SchedulePendingSidecarKind, error: unknown): void {
    const errText = error instanceof Error ? error.message : String(error);
    this.db.prepare(`
      UPDATE schedule_pending_sidecars
      SET attempts = attempts + 1, last_error = ?, updated_at = ?
      WHERE app_id = ? AND task_id = ? AND kind = ?
    `).run(errText, new Date().toISOString(), appId, taskId, kind);
  }

  completePendingSidecar(appId: string, taskId: string, kind: SchedulePendingSidecarKind): void {
    this.db.prepare(`
      DELETE FROM schedule_pending_sidecars WHERE app_id = ? AND task_id = ? AND kind = ?
    `).run(appId, taskId, kind);
  }

  listPendingSidecars(appId: string, taskId?: string): SchedulePendingSidecar[] {
    const rows = (taskId
      ? this.db.prepare(`
          SELECT app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at
          FROM schedule_pending_sidecars WHERE app_id = ? AND task_id = ?
          ORDER BY updated_at ASC, kind ASC
        `).all(appId, taskId)
      : this.db.prepare(`
          SELECT app_id, task_id, kind, payload_json, attempts, last_error, idempotency_key, updated_at
          FROM schedule_pending_sidecars WHERE app_id = ?
          ORDER BY updated_at ASC, kind ASC
        `).all(appId)) as Array<Record<string, unknown>>;
    return rows.map(row => {
      let task: ScheduledTask | undefined;
      if (typeof row.payload_json === 'string' && row.payload_json) {
        try { task = parseTask(row.payload_json, appId); } catch { /* leave undefined */ }
      }
      return {
        appId: String(row.app_id),
        taskId: String(row.task_id),
        kind: String(row.kind) as SchedulePendingSidecarKind,
        ...(task ? { task } : {}),
        attempts: Number(row.attempts ?? 0),
        ...(typeof row.last_error === 'string' ? { lastError: row.last_error } : {}),
        ...(typeof row.idempotency_key === 'string' ? { idempotencyKey: row.idempotency_key } : {}),
        updatedAt: String(row.updated_at),
      };
    });
  }

  isDelegationInvalidated(appId: string, taskId: string): boolean {
    const row = this.db.prepare(
      'SELECT revoked_version FROM schedule_revoked_delegation_versions WHERE app_id = ? AND task_id = ?',
    ).get(appId, taskId) as { revoked_version?: number } | undefined;
    return Boolean(row && Number(row.revoked_version ?? 0) > 0);
  }

  private writeMutationAudit(
    appId: string,
    taskId: string,
    action: string,
    beforeHash: string | null,
    afterHash: string | null,
    outcome: string,
    audit?: ScheduleMutationAuditEntry,
  ): void {
    this.db.prepare(`
      INSERT INTO schedule_mutation_audit
        (app_id, task_id, session_id, execution_turn_id, execution_attempt, worker_generation,
         action, before_hash, after_hash, outcome, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      appId,
      taskId,
      audit?.sessionId ?? null,
      audit?.turnId ?? null,
      audit?.dispatchAttempt ?? null,
      audit?.workerGeneration ?? null,
      action,
      beforeHash,
      afterHash,
      outcome,
      new Date().toISOString(),
    );
  }

  listMutationAudit(appId: string, taskId?: string): Array<Record<string, unknown>> {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM schedule_mutation_audit WHERE app_id = ? AND task_id = ? ORDER BY id ASC').all(appId, taskId)
      : this.db.prepare('SELECT * FROM schedule_mutation_audit WHERE app_id = ? ORDER BY id ASC').all(appId);
    return rows as Array<Record<string, unknown>>;
  }

  bindActiveRunAnchor(input: {
    appId: string;
    taskId: string;
    chatId: string;
    rootMessageId: string | null;
    runId: string;
    sessionId?: string | null;
    workerGeneration?: number | null;
    expectedVersion?: number;
    expectedRunId?: string;
    expectedSessionId?: string | null;
    expectedGeneration?: number | null;
    replaceExistingRun?: boolean;
    allowPausedManual?: boolean;
  }): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const now = new Date().toISOString();
      const record = this.getRecord(input.appId, input.taskId);
      if (!record || record.state === 'revoked') {
        this.db.exec('ROLLBACK;');
        return false;
      }
      if (record.state === 'paused'
        && !(input.allowPausedManual && record.task.manualRunAuthorization?.runId === input.runId)) {
        this.db.exec('ROLLBACK;');
        return false;
      }
      const existing = this.getScopeBinding(input.appId, input.taskId);
      if (!existing) {
        if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
          this.db.exec('ROLLBACK;');
          return false;
        }
        if (input.expectedRunId !== undefined) {
          this.db.exec('ROLLBACK;');
          return false;
        }
        const task = record.task;
        const installationKey = input.appId;
        const tenantKey = input.appId;
        const spaceKey = `default:${installationKey}:${input.appId}:${task.chatId}`;
        const managementScope: SessionScopeKind = task.chatType === 'p2p'
          ? 'p2p'
          : task.executionPosition === 'topic' ? 'thread' : 'chat';
        const fixedRoot = task.executionPosition === 'topic' ? (task.rootMessageId ?? null) : null;
        this.db.prepare(`
          INSERT INTO schedule_task_scopes
            (app_id, task_id, installation_key, tenant_key, space_key, management_scope, fixed_root_message_id,
             active_run_chat_id, active_run_root_message_id, active_run_id,
             active_run_session_id, active_run_generation, active_run_version, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `).run(
          input.appId, input.taskId, installationKey, tenantKey, spaceKey, managementScope, fixedRoot,
          input.chatId, input.rootMessageId, input.runId,
          input.sessionId ?? null, input.workerGeneration ?? null, now,
        );
        this.db.exec('COMMIT;');
        return true;
      }
      if (input.expectedVersion !== undefined && existing.activeRunVersion !== input.expectedVersion) {
        this.db.exec('ROLLBACK;');
        return false;
      }
      if (input.expectedRunId !== undefined && existing.activeRunId !== input.expectedRunId) {
        this.db.exec('ROLLBACK;');
        return false;
      }
      if (input.expectedSessionId !== undefined && (existing.activeRunSessionId ?? null) !== (input.expectedSessionId ?? null)) {
        this.db.exec('ROLLBACK;');
        return false;
      }
      if (input.expectedGeneration !== undefined && (existing.activeRunGeneration ?? null) !== (input.expectedGeneration ?? null)) {
        this.db.exec('ROLLBACK;');
        return false;
      }
      if (existing.activeRunId && existing.activeRunId !== input.runId && !input.replaceExistingRun) {
        this.db.exec('ROLLBACK;');
        return false;
      }
      if (existing.activeRunId === input.runId) {
        if (input.sessionId && existing.activeRunSessionId && existing.activeRunSessionId !== input.sessionId) {
          this.db.exec('ROLLBACK;');
          return false;
        }
        if (typeof input.workerGeneration === 'number'
          && typeof existing.activeRunGeneration === 'number'
          && input.workerGeneration < existing.activeRunGeneration) {
          this.db.exec('ROLLBACK;');
          return false;
        }
      }
      this.db.prepare(`
        UPDATE schedule_task_scopes
        SET active_run_chat_id = ?, active_run_root_message_id = ?, active_run_id = ?,
            active_run_session_id = ?, active_run_generation = ?,
            active_run_version = active_run_version + 1, updated_at = ?
        WHERE app_id = ? AND task_id = ?
      `).run(
        input.chatId, input.rootMessageId, input.runId,
        input.sessionId ?? null, input.workerGeneration ?? null,
        now, input.appId, input.taskId,
      );
      this.db.exec('COMMIT;');
      return true;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    }
  }

  clearActiveRunAnchor(appId: string, taskId: string, runId?: string): void {
    const now = new Date().toISOString();
    if (runId !== undefined) {
      this.db.prepare(`
        UPDATE schedule_task_scopes
        SET active_run_chat_id = NULL, active_run_root_message_id = NULL, active_run_id = NULL,
            active_run_session_id = NULL, active_run_generation = NULL,
            active_run_version = active_run_version + 1, updated_at = ?
        WHERE app_id = ? AND task_id = ? AND active_run_id = ?
      `).run(now, appId, taskId, runId);
      return;
    }
    this.db.prepare(`
      UPDATE schedule_task_scopes
      SET active_run_chat_id = NULL, active_run_root_message_id = NULL, active_run_id = NULL,
          active_run_session_id = NULL, active_run_generation = NULL,
          active_run_version = active_run_version + 1, updated_at = ?
      WHERE app_id = ? AND task_id = ?
    `).run(now, appId, taskId);
  }

  listActiveRunAnchors(appId: string): Array<{ taskId: string; runId: string; sessionId?: string | null; workerGeneration?: number | null }> {
    const rows = this.db.prepare(`
      SELECT task_id, active_run_id, active_run_session_id, active_run_generation
      FROM schedule_task_scopes
      WHERE app_id = ? AND active_run_id IS NOT NULL
    `).all(appId) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      taskId: String(row.task_id),
      runId: String(row.active_run_id),
      sessionId: typeof row.active_run_session_id === 'string' ? row.active_run_session_id : null,
      workerGeneration: typeof row.active_run_generation === 'number' ? row.active_run_generation : null,
    }));
  }

  private readPersonalRunAuthorization(appId: string, taskId: string): {
    enabled: boolean; revision: string; openId: string; unionId: string; taskKey: string;
  } | undefined {
    const row = this.db.prepare(`SELECT enabled, revision, actor_open_id, actor_union_id, task_key
      FROM schedule_personal_run_authorizations WHERE app_id=? AND task_id=?`).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    if ((row.enabled !== 0 && row.enabled !== 1)
      || typeof row.revision !== 'string' || !isSchedulePersonalRunAuthorizationRevision(row.revision)
      || typeof row.actor_open_id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/.test(row.actor_open_id)
      || typeof row.actor_union_id !== 'string' || !/^on_[A-Za-z0-9_-]+$/.test(row.actor_union_id)
      || typeof row.task_key !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(row.task_key)) {
      throw new Error('schedule_personal_auth_corrupt');
    }
    return { enabled: row.enabled === 1, revision: row.revision, openId: row.actor_open_id,
      unionId: row.actor_union_id, taskKey: row.task_key };
  }

  personalRunAuthorization(appId: string, taskId: string): SchedulePersonalRunAuthorizationSnapshot | undefined {
    const record = this.getRecord(appId, taskId);
    if (!record || record.state === 'revoked') return;
    return { enabled: record.kind !== 'delegated' && record.runScopes.includes('bytedcli'),
      revision: record.personalRunAuthorizationRevision ?? null,
      taskKey: schedulePersonalRunAuthorizationTaskKey(record.task) };
  }

  setPersonalRunAuthorization(appId: string, taskId: string, input: SchedulePersonalRunAuthorizationUpdate):
    SchedulePersonalRunAuthorizationSnapshot {
    if (!input || typeof input.enabled !== 'boolean' || typeof input.taskKey !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(input.taskKey)
      || !isSchedulePersonalRunAuthorizationRevision(input.expectedRevision)) throw new Error('schedule_personal_auth_invalid');
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    try {
      const record = this.getRecord(appId, taskId);
      if (!record || record.state === 'revoked') throw new Error('unknown_schedule');
      if (record.kind === 'delegated') throw new Error('schedule_personal_auth_delegated');
      if (input.taskKey !== schedulePersonalRunAuthorizationTaskKey(record.task)
        || input.expectedRevision !== (record.personalRunAuthorizationRevision ?? null)) {
        throw new Error('schedule_personal_auth_stale');
      }
      const actor = input.actor;
      if (input.enabled) {
        if (isTalkerScheduledTask(record.task)) throw new Error('schedule_personal_auth_talker');
        const runAs = scheduledTaskRunAs(record.task, appId);
        if (!actor || actor.larkAppId !== appId || !/^ou_[A-Za-z0-9_-]+$/.test(actor.openId)
          || !/^on_[A-Za-z0-9_-]+$/.test(actor.unionId) || runAs?.larkAppId !== appId
          || actor.unionId !== runAs.unionId || !runAs.openId) {
          throw new Error(runAs?.larkAppId === appId && runAs.unionId && !runAs.openId
            ? 'execution_open_id_unresolved' : 'schedule_personal_auth_person_mismatch');
        }
        if (actor.openId !== runAs.openId) throw new Error('schedule_personal_auth_person_mismatch');
      }
      const old = this.readPersonalRunAuthorization(appId, taskId);
      if (input.enabled !== record.runScopes.includes('bytedcli') || (!input.enabled && old?.enabled)) {
        if (!actor && !old) throw new Error('schedule_personal_auth_person_mismatch');
        const revision = randomUUID(), now = new Date().toISOString();
        this.db.prepare(`INSERT INTO schedule_personal_run_authorizations
          (app_id, task_id, enabled, revision, actor_open_id, actor_union_id, task_key, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(app_id, task_id) DO UPDATE SET enabled=excluded.enabled, revision=excluded.revision,
            actor_open_id=excluded.actor_open_id, actor_union_id=excluded.actor_union_id,
            task_key=excluded.task_key, updated_at=excluded.updated_at`)
          .run(appId, taskId, input.enabled ? 1 : 0, revision, input.enabled ? actor!.openId : old!.openId,
            input.enabled ? actor!.unionId : old!.unionId, input.taskKey, now);
        this.db.prepare(`INSERT INTO schedule_personal_run_authorization_audit
          (revision, app_id, task_id, action, operator_union_id, task_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(revision, appId, taskId, input.enabled ? 'grant' : 'revoke', actor?.unionId ?? null, input.taskKey, now);
        this.db.prepare('UPDATE schedule_background_executions SET revoked=1 WHERE app_id=? AND task_id=?').run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      this.db.exec('COMMIT;');
      retired.forEach(cleanupBackgroundJobHome);
      return this.personalRunAuthorization(appId, taskId)!;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no transaction after commit */ }
      throw error;
    }
  }

  private invalidatePersonalRunAuthorization(appId: string, taskId: string): void {
    const grant = this.readPersonalRunAuthorization(appId, taskId);
    if (!grant?.enabled) return;
    const revision = randomUUID(), now = new Date().toISOString();
    this.db.prepare(`UPDATE schedule_personal_run_authorizations SET enabled=0, revision=?, updated_at=?
      WHERE app_id=? AND task_id=?`).run(revision, now, appId, taskId);
    this.db.prepare(`INSERT INTO schedule_personal_run_authorization_audit
      (revision, app_id, task_id, action, operator_union_id, task_key, created_at) VALUES (?, ?, ?, 'invalidate', NULL, ?, ?)`)
      .run(revision, appId, taskId, grant.taskKey, now);
  }

  /** A protected companion can change effective work without changing the task
   * row (precondition enable/disable). Retire consent and every old background
   * root atomically; callers stage their companion rollback around this write. */
  invalidatePersonalRunAuthorizationForDefinitionChange(appId: string, taskId: string): void {
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    try {
      const record = this.getRecord(appId, taskId);
      if (!record || record.state === 'revoked') throw new Error('unknown_schedule');
      // Delegated tasks keep their original permission and precondition model;
      // this entry retires only ordinary-task personal grants.
      if (record.kind === 'delegated') {
        this.db.exec('COMMIT;');
        return;
      }
      this.invalidatePersonalRunAuthorization(appId, taskId);
      this.db.prepare('UPDATE schedule_background_executions SET revoked=1 WHERE app_id=? AND task_id=?').run(appId, taskId);
      retired = this.backgroundJobIds(appId, taskId);
      this.db.exec('COMMIT;');
      retired.forEach(cleanupBackgroundJobHome);
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no transaction after commit */ }
      throw error;
    }
  }

  createDirect(
    task: ScheduledTask,
    turn?: ScheduleDirectCreateAudit,
    personalRunActor?: SchedulePersonalRunActor,
  ): ScheduledTask {
    return this.createDirectWithReplay(task, turn, personalRunActor).task;
  }

  createDirectWithReplay(
    task: ScheduledTask,
    turn?: ScheduleDirectCreateAudit,
    personalRunActor?: SchedulePersonalRunActor,
  ): ScheduleDirectCreateResult {
    const appId = task.larkAppId;
    if (typeof appId !== 'string' || !appId) {
      throw new Error('schedule_authority_app_required');
    }
    if (turn?.turnId !== undefined && (typeof turn.turnId !== 'string' || !turn.turnId)) {
      throw new Error('schedule_authority_invalid_turn_id');
    }
    if (turn?.targetGeneration !== undefined
      && (!Number.isSafeInteger(turn.targetGeneration) || turn.targetGeneration < 0)) {
      throw new Error('schedule_authority_invalid_generation');
    }
    const now = new Date().toISOString();
    // Register before the transaction opens: the SQLite COMMIT is the first
    // durable publication of this task's references, so a collection cycle
    // scanning concurrently must already mark them. The JSON projection is
    // written only afterwards and cannot fence this commit by itself.
    const release = reserveManagedDirectories(task);
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      const existing = this.getRecord(appId, task.id);
      if (existing) {
        if (existing.state === 'revoked') throw new Error('schedule_task_id_conflict');
        const incomingReqHash = taskRequestHash(task);
        const storedReqRow = this.db.prepare(`
          SELECT request_hash FROM schedule_create_request_definitions WHERE app_id = ? AND task_id = ?
        `).get(appId, task.id) as { request_hash?: unknown } | undefined;
        const matchesExact = taskHashV2(existing.task) === taskHashV2(task);
        const bothRelativeOnce = existing.task.parsed?.kind === 'once'
          && task.parsed?.kind === 'once'
          && isRelativeScheduleExpression(existing.task.schedule)
          && isRelativeScheduleExpression(task.schedule);
        const matchesFrozenRelative = bothRelativeOnce
          && typeof storedReqRow?.request_hash === 'string'
          && storedReqRow.request_hash === incomingReqHash
          && taskRequestHash(existing.task) === incomingReqHash;
        if (!matchesExact && !matchesFrozenRelative) throw new Error('schedule_task_id_conflict');
        this.db.exec('COMMIT;');
        return { task: existing.task, replay: true };
      }
      normalizeScheduleResultDelivery(task.resultDelivery);
      const hash = taskHash(task);
      const hashV2 = taskHashV2(task);
      const reqHash = taskRequestHash(task);
      this.db.prepare(`
        INSERT INTO schedule_authority_tasks
          (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
           control_open_id, control_union_id, run_scopes_json, target_turn_id, target_generation,
           source_message_id, source_session_id, created_at, updated_at)
        VALUES (1, ?, ?, 'direct', ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)
      `).run(
        appId, task.id, stateFor(task), JSON.stringify(task), hash,
        task.ownerOpenId ?? null, task.ownerUnionId ?? null,
        turn?.turnId ?? null, turn?.targetGeneration ?? null,
        turn?.sourceMessageId ?? null, turn?.sourceSessionId ?? null,
        now, now,
      );
      this.upsertDefinitionHashV2(appId, task.id, hash, hashV2, now, now);
      this.db.prepare(`
        INSERT INTO schedule_create_request_definitions (app_id, task_id, request_hash, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(app_id, task_id) DO UPDATE SET request_hash = excluded.request_hash
      `).run(appId, task.id, reqHash, now);
      const installationKey = turn?.installationKey ?? appId;
      const tenantKey = turn?.tenantKey ?? installationKey;
      const spaceKey = turn?.spaceKey ?? `default:${installationKey}:${appId}:${task.chatId}`;
      const managementScope: SessionScopeKind = turn?.managementScope
        ?? (task.chatType === 'p2p' ? 'p2p' : task.executionPosition === 'topic' ? 'thread' : 'chat');
      const fixedRoot = turn?.fixedRootMessageId !== undefined
        ? turn.fixedRootMessageId
        : (task.executionPosition === 'topic' ? (task.rootMessageId ?? null) : null);
      this.db.prepare(`
        INSERT INTO schedule_task_scopes
          (app_id, task_id, installation_key, tenant_key, space_key, management_scope, fixed_root_message_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(appId, task.id, installationKey, tenantKey, spaceKey, managementScope, fixedRoot, now);
      if (personalRunActor) {
        if (isTalkerScheduledTask(task)) throw new Error('schedule_personal_auth_talker');
        const actor = personalRunActor, runAs = scheduledTaskRunAs(task, appId);
        if (actor.larkAppId !== appId || !/^ou_[A-Za-z0-9_-]+$/.test(actor.openId)
          || !/^on_[A-Za-z0-9_-]+$/.test(actor.unionId) || runAs?.larkAppId !== appId
          || actor.unionId !== runAs.unionId || !runAs.openId) {
          throw new Error(runAs?.larkAppId === appId && runAs.unionId && !runAs.openId
            ? 'execution_open_id_unresolved' : 'schedule_personal_auth_person_mismatch');
        }
        if (actor.openId !== runAs.openId) throw new Error('schedule_personal_auth_person_mismatch');
        const revision = randomUUID(), taskKey = schedulePersonalRunAuthorizationTaskKey(task);
        this.db.prepare(`INSERT INTO schedule_personal_run_authorizations
          (app_id, task_id, enabled, revision, actor_open_id, actor_union_id, task_key, updated_at)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?)`).run(appId, task.id, revision, actor.openId, actor.unionId, taskKey, now);
        this.db.prepare(`INSERT INTO schedule_personal_run_authorization_audit
          (revision, app_id, task_id, action, operator_union_id, task_key, created_at)
          VALUES (?, ?, ?, 'grant', ?, ?, ?)`).run(revision, appId, task.id, actor.unionId, taskKey, now);
      }
      this.writeMutationAudit(appId, task.id, 'create', null, hashV2, 'created', {
        sessionId: turn?.sourceSessionId,
        turnId: turn?.turnId,
        dispatchAttempt: turn?.dispatchAttempt,
        workerGeneration: turn?.targetGeneration,
      });
      beforeCommitTestHook?.();
      this.db.exec('COMMIT;');
      return { task, replay: false };
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      release();
    }
  }

  updateTask(
    appId: string,
    taskId: string,
    mutate: (task: ScheduledTask) => ScheduledTask | undefined,
    runtimeRootTransition?: {
      reason: ScheduleRuntimeRootTransitionReason;
      afterRoot: string;
      awaitSession?: boolean;
      activeRunGuard?: {
        appId: string;
        chatId: string;
        runId: string;
        sessionId: string;
        workerGeneration: number;
        expectedRunId: string;
        expectedSessionId: string;
        expectedGeneration: number;
        expectedVersion?: number;
        allowPausedManual?: boolean;
      };
    },
    expectedFingerprint?: string,
    audit?: ScheduleMutationAuditEntry,
  ): ScheduledTask | undefined {
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    let releaseEdit: (() => void) | undefined;
    try {
      const record = this.getRecord(appId, taskId);
      if (!record || record.state === 'revoked') {
        this.db.exec('COMMIT;');
        return;
      }
      const guard = runtimeRootTransition?.activeRunGuard;
      if (guard) {
        if (record.state === 'paused'
          && !(guard.allowPausedManual && record.task.manualRunAuthorization?.runId === guard.runId)) {
          this.db.exec('ROLLBACK;');
          return;
        }
        const scope = record.scopeBinding;
        if (!scope
          || (guard.expectedVersion !== undefined && scope.activeRunVersion !== guard.expectedVersion)
          || scope.activeRunId !== guard.expectedRunId
          || (scope.activeRunSessionId ?? null) !== guard.expectedSessionId
          || (scope.activeRunGeneration ?? null) !== guard.expectedGeneration) {
          this.db.exec('ROLLBACK;');
          return;
        }
      }
      // The early scheduler check is only an optimization. This comparison is
      // authoritative because BEGIN IMMEDIATE pins the row across connections.
      assertScheduleTaskGeneration(record.task, expectedFingerprint, record.scopeBinding?.activeRunVersion ?? 0);
      const next = mutate(structuredClone(record.task));
      if (!next) {
        this.db.exec('COMMIT;');
        return record.task;
      }
      if (JSON.stringify(next.resultDelivery) !== JSON.stringify(record.task.resultDelivery)) {
        normalizeScheduleResultDelivery(next.resultDelivery);
      }
      if (next.enabled !== record.task.enabled
        || backgroundAuthorityKey(next) !== backgroundAuthorityKey(record.task)
        || (record.kind !== 'delegated'
          && schedulePersonalRunAuthorizationTaskKey(next) !== schedulePersonalRunAuthorizationTaskKey(record.task))) {
        delete next.manualRunAuthorization;
      }

      const beforeHash = taskHash(record.task);
      const afterHash = taskHash(next);
      const beforeHashV2 = taskHashV2(record.task);
      const afterHashV2 = taskHashV2(next);
      const preconditionRefChanged = next.preconditionRef !== record.task.preconditionRef;
      let pending: ScheduleRuntimeRootTransition | undefined;
      if (runtimeRootTransition) {
        const afterRoot = runtimeRootTransition.afterRoot.trim();
        const beforeNonRootHash = taskHash({ ...record.task, rootMessageId: undefined });
        const afterNonRootHash = taskHash({ ...next, rootMessageId: undefined });
        if (!afterRoot || next.rootMessageId !== afterRoot
          || next.preconditionRef !== record.task.preconditionRef
          || next.createdAt !== record.task.createdAt
          || beforeNonRootHash !== afterNonRootHash || beforeHash === afterHash) {
          throw new Error('schedule_runtime_root_transition_invalid');
        }
        pending = this.readRuntimeRootTransition(appId, taskId);
        if (pending && (pending.reason !== runtimeRootTransition.reason
          || pending.beforeRootMessageId !== record.task.rootMessageId
          || pending.afterRootMessageId !== afterRoot
          || pending.beforeCanonicalInputHash !== beforeHash
          || pending.afterCanonicalInputHash !== afterHash
          || pending.taskCreatedAt !== record.task.createdAt
          || pending.preconditionRef !== record.task.preconditionRef
          || pending.awaitSession !== (runtimeRootTransition.awaitSession === true))) {
          throw new Error('schedule_runtime_root_transition_conflict');
        }
      } else if (beforeHash !== afterHash || preconditionRefChanged) {
        const existing = this.readRuntimeRootTransition(appId, taskId);
        if (existing?.awaitSession) {
          // A fresh published root is not yet owned by a session. A canonical
          // or protected-ref edit may not silently delete its only reuse proof;
          // callers receive an in-flight refusal and may retry after dispatch settles.
          throw new Error('schedule_runtime_root_session_pending');
        }
      }

      // An edit (e.g. a prompt that now names a managed version) publishes new
      // references with the UPDATE; register only the delta vs the old row.
      releaseEdit = reserveManagedDirectories(next, record.task);
      const state = stateFor(next);
      if ((state !== 'active' && !(state === 'completed' && isAutoCompletedSchedule(next))
          && !next.manualRunAuthorization)
        || next.manualRunAuthorization?.runId !== record.task.manualRunAuthorization?.runId
        || backgroundAuthorityKey(next) !== backgroundAuthorityKey(record.task)
        || (record.kind !== 'delegated'
          && schedulePersonalRunAuthorizationTaskKey(next) !== schedulePersonalRunAuthorizationTaskKey(record.task))) {
        this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      const now = new Date().toISOString();
      const definitionChanged = beforeHashV2 !== afterHashV2 || preconditionRefChanged;
      const personalAuthKeyChanged = schedulePersonalRunAuthorizationTaskKey(next)
        !== schedulePersonalRunAuthorizationTaskKey(record.task);
      if (record.kind !== 'delegated' && personalAuthKeyChanged) {
        this.invalidatePersonalRunAuthorization(appId, taskId);
      }
      if (record.kind === 'delegated' && definitionChanged) {
        // Tombstone the legacy delegated grant in the companion table so editing
        // a delegated task unbinds old personal credentials permanently, even if
        // a later edit reverts the prompt text back.
        this.db.prepare(`
          INSERT INTO schedule_revoked_delegation_versions (app_id, task_id, revoked_version, revoked_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(app_id, task_id) DO UPDATE SET
            revoked_version = schedule_revoked_delegation_versions.revoked_version + 1,
            revoked_at = excluded.revoked_at
        `).run(appId, taskId, now);
        this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      this.db.prepare(`
        UPDATE schedule_authority_tasks
        SET state = ?, task_json = ?, canonical_hash = ?, updated_at = ?
        WHERE app_id = ? AND task_id = ?
      `).run(state, JSON.stringify(next), afterHash, now, appId, taskId);
      this.upsertDefinitionHashV2(appId, taskId, afterHash, afterHashV2, now, now);
      if (guard && runtimeRootTransition) {
        this.db.prepare(`
          UPDATE schedule_task_scopes
          SET active_run_chat_id = ?, active_run_root_message_id = ?, active_run_id = ?,
              active_run_session_id = ?, active_run_generation = ?,
              active_run_version = active_run_version + 1, updated_at = ?
          WHERE app_id = ? AND task_id = ?
        `).run(
          guard.chatId, runtimeRootTransition.afterRoot.trim(), guard.runId,
          guard.sessionId, guard.workerGeneration,
          now, appId, taskId,
        );
      } else if (next.chatId !== record.task.chatId) {
        this.db.prepare(`
          UPDATE schedule_task_scopes
          SET active_run_chat_id = NULL, active_run_root_message_id = NULL, active_run_id = NULL,
              active_run_session_id = NULL, active_run_generation = NULL,
              active_run_version = active_run_version + 1, updated_at = ?
          WHERE app_id = ? AND task_id = ?
        `).run(now, appId, taskId);
      }
      if (audit) {
        this.writeMutationAudit(appId, taskId, audit.action ?? 'update', beforeHashV2, afterHashV2, 'updated', audit);
      }
      // For a non-delegated task the control columns ARE its creator (captured
      // from the task at creation). Keep them in step when an edit records a
      // new creator. A delegated task's control is the delegation and is never
      // derived from the task row.
      if (record.kind !== 'delegated'
        && (next.ownerOpenId !== record.task.ownerOpenId || next.ownerUnionId !== record.task.ownerUnionId)) {
        this.db.prepare(`
          UPDATE schedule_authority_tasks SET control_open_id = ?, control_union_id = ?
          WHERE app_id = ? AND task_id = ?
        `).run(next.ownerOpenId ?? null, next.ownerUnionId ?? null, appId, taskId);
      }

      if (runtimeRootTransition) {
        if (pending) {
          this.db.prepare(`UPDATE schedule_runtime_root_transitions SET updated_at = ?
            WHERE app_id = ? AND task_id = ? AND state = 'pending'`).run(now, appId, taskId);
        } else {
          this.db.prepare(`
            INSERT INTO schedule_runtime_root_transitions
              (app_id, task_id, reason, state, await_session, before_root, after_root,
               before_canonical_hash, after_canonical_hash, task_created_at,
               precondition_ref, created_at, updated_at)
            VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            appId, taskId, runtimeRootTransition.reason, runtimeRootTransition.awaitSession === true ? 1 : 0,
            record.task.rootMessageId ?? null, runtimeRootTransition.afterRoot.trim(),
            beforeHash, afterHash, record.task.createdAt,
            record.task.preconditionRef ?? null, now, now,
          );
        }
      } else if (beforeHash !== afterHash || preconditionRefChanged) {
        // A different canonical edit invalidates any older root intent. Managed
        // precondition edits replay that intent before reaching this write;
        // all other canonical writers must fail closed rather than replay a
        // transition whose before/after identity no longer matches.
        this.db.prepare('DELETE FROM schedule_runtime_root_transitions WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
      }
      this.db.exec('COMMIT;');
      retired.forEach(cleanupBackgroundJobHome);
      return next;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    } finally {
      releaseEdit?.();
    }
  }

  private readRuntimeRootTransition(appId: string, taskId: string): ScheduleRuntimeRootTransition | undefined {
    const row = this.db.prepare(`
      SELECT reason, state, await_session, before_root, after_root, before_canonical_hash,
             after_canonical_hash, task_created_at, precondition_ref, created_at, updated_at
      FROM schedule_runtime_root_transitions WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    if ((row.reason !== 'task-materialize' && row.reason !== 'follow-active')
      || (row.state !== 'pending' && row.state !== 'awaiting-session')
      || (row.await_session !== 0 && row.await_session !== 1)
      || (row.before_root !== null && typeof row.before_root !== 'string')
      || typeof row.after_root !== 'string' || row.after_root.trim().length === 0
      || typeof row.before_canonical_hash !== 'string'
      || typeof row.after_canonical_hash !== 'string'
      || typeof row.task_created_at !== 'string'
      || (row.precondition_ref !== null && typeof row.precondition_ref !== 'string')
      || typeof row.created_at !== 'string' || typeof row.updated_at !== 'string') {
      throw new Error('schedule_runtime_root_transition_corrupt');
    }
    return {
      reason: row.reason,
      state: row.state,
      awaitSession: row.await_session === 1,
      ...(typeof row.before_root === 'string' ? { beforeRootMessageId: row.before_root } : {}),
      afterRootMessageId: row.after_root,
      beforeCanonicalInputHash: row.before_canonical_hash,
      afterCanonicalInputHash: row.after_canonical_hash,
      taskCreatedAt: row.task_created_at,
      ...(typeof row.precondition_ref === 'string' ? { preconditionRef: row.precondition_ref } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Load an exact, still-current pending transition. Any canonical drift,
   *  identity drift or root drift refuses recovery instead of choosing a
   *  heuristic prior root. */
  getPendingRuntimeRootTransition(appId: string, taskId: string): PendingScheduleRuntimeRootTransition | undefined {
    const transition = this.readRuntimeRootTransition(appId, taskId);
    if (!transition) return;
    const record = this.getRecord(appId, taskId);
    if (!record || record.state === 'revoked') {
      throw new Error('schedule_runtime_root_transition_task_missing');
    }
    const afterTask = record.task;
    if (afterTask.createdAt !== transition.taskCreatedAt
      || afterTask.rootMessageId !== transition.afterRootMessageId
      || afterTask.preconditionRef !== transition.preconditionRef
      || taskHash(afterTask) !== transition.afterCanonicalInputHash) {
      throw new Error('schedule_runtime_root_transition_after_mismatch');
    }
    const beforeTask: ScheduledTask = {
      ...afterTask,
      rootMessageId: transition.beforeRootMessageId,
    };
    if (taskHash(beforeTask) !== transition.beforeCanonicalInputHash) {
      throw new Error('schedule_runtime_root_transition_before_mismatch');
    }
    return { transition, beforeTask, afterTask };
  }

  completeRuntimeRootTransition(appId: string, taskId: string, expectedAfterHash: string): void {
    const result = this.db.prepare(`DELETE FROM schedule_runtime_root_transitions
      WHERE app_id = ? AND task_id = ? AND state = 'pending' AND after_canonical_hash = ?`)
      .run(appId, taskId, expectedAfterHash);
    if (Number(result.changes) !== 1) throw new Error('schedule_runtime_root_transition_completion_conflict');
  }

  markRuntimeRootTransitionAwaitingSession(appId: string, taskId: string, expectedAfterHash: string): void {
    const result = this.db.prepare(`UPDATE schedule_runtime_root_transitions
      SET state = 'awaiting-session', updated_at = ?
      WHERE app_id = ? AND task_id = ? AND state = 'pending' AND await_session = 1 AND after_canonical_hash = ?`)
      .run(new Date().toISOString(), appId, taskId, expectedAfterHash);
    if (Number(result.changes) === 1) return;
    const current = this.readRuntimeRootTransition(appId, taskId);
    if (current?.state === 'awaiting-session' && current.awaitSession
      && current.afterCanonicalInputHash === expectedAfterHash) return;
    throw new Error('schedule_runtime_root_transition_session_conflict');
  }

  completeRuntimeRootSession(appId: string, taskId: string, expectedAfterHash: string): void {
    const result = this.db.prepare(`DELETE FROM schedule_runtime_root_transitions
      WHERE app_id = ? AND task_id = ? AND state = 'awaiting-session'
        AND await_session = 1 AND after_canonical_hash = ?`)
      .run(appId, taskId, expectedAfterHash);
    if (Number(result.changes) !== 1) throw new Error('schedule_runtime_root_session_completion_conflict');
  }

  revoke(appId: string, taskId: string, expectedFingerprint?: string, audit?: ScheduleMutationAuditEntry): boolean {
    // Job reads join the authority row, so this atomic tombstone also retires jobs.
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const current = this.getRecord(appId, taskId);
      if (expectedFingerprint !== undefined && current) {
        assertScheduleTaskGeneration(current.task, expectedFingerprint, current.scopeBinding?.activeRunVersion ?? 0);
      }
      const now = new Date().toISOString();
      const result = this.db.prepare(`
        UPDATE schedule_authority_tasks SET state = 'revoked', updated_at = ?
        WHERE app_id = ? AND task_id = ? AND state != 'revoked'
      `).run(now, appId, taskId);
      if (Number(result.changes) > 0) {
        this.db.prepare(`
          UPDATE schedule_task_definition_hashes
          SET v1_pending_upgrade = 0,
              pending_v1_task_json = NULL,
              pending_v1_hash = NULL,
              pending_v1_updated_at = NULL
          WHERE app_id = ? AND task_id = ?
        `).run(appId, taskId);
        this.invalidatePersonalRunAuthorization(appId, taskId);
        this.db.prepare('DELETE FROM schedule_runtime_root_transitions WHERE app_id = ? AND task_id = ?')
          .run(appId, taskId);
        this.db.prepare(`
          UPDATE schedule_task_scopes
          SET revoked_active_run_chat_id = COALESCE(active_run_chat_id, revoked_active_run_chat_id),
              revoked_active_run_root_message_id = CASE WHEN active_run_id IS NOT NULL THEN active_run_root_message_id ELSE revoked_active_run_root_message_id END,
              revoked_active_run_id = COALESCE(active_run_id, revoked_active_run_id),
              revoked_active_run_session_id = CASE WHEN active_run_id IS NOT NULL THEN active_run_session_id ELSE revoked_active_run_session_id END,
              revoked_active_run_generation = CASE WHEN active_run_id IS NOT NULL THEN active_run_generation ELSE revoked_active_run_generation END,
              active_run_chat_id = NULL, active_run_root_message_id = NULL, active_run_id = NULL,
              active_run_session_id = NULL, active_run_generation = NULL,
              active_run_version = active_run_version + 1, updated_at = ?
          WHERE app_id = ? AND task_id = ?
        `).run(now, appId, taskId);
        this.enqueuePendingSidecarInTx(appId, taskId, 'projection_remove', current?.task, now);
        this.enqueuePendingSidecarInTx(appId, taskId, 'precondition_cleanup', current?.task, now);
        this.enqueuePendingSidecarInTx(appId, taskId, 'log_cleanup', current?.task, now);
        this.enqueuePendingSidecarInTx(appId, taskId, 'removed_observer', current?.task, now, undefined, `${appId}:${taskId}:revoked:${now}`);
        if (audit) {
          this.writeMutationAudit(appId, taskId, audit.action ?? 'remove',
            current ? taskHashV2(current.task) : null, null, 'revoked', audit);
        }
      }
      this.db.exec('COMMIT;');
      if (Number(result.changes) > 0) this.backgroundJobIds(appId, taskId).forEach(cleanupBackgroundJobHome);
      return Number(result.changes) > 0;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* no-op */ }
      throw error;
    }
  }

  private backgroundJobIds(appId: string, taskId: string): string[] {
    return (this.db.prepare('SELECT id FROM schedule_background_executions WHERE app_id = ? AND task_id = ?')
      .all(appId, taskId) as Array<{ id: string }>).map(row => row.id);
  }

  registerBackgroundExecution(job: BackgroundExecutionRegistration): void {
    this.db.exec('BEGIN IMMEDIATE;');
    const retired: string[] = [];
    try {
      const record = this.getRecord(job.appId, job.taskId);
      if (!record || record.kind !== 'direct'
        || (record.state !== 'active' && !(record.state === 'completed' && isAutoCompletedSchedule(record.task))
          && !(record.state === 'paused' && isManualScheduledTurn(record.task, job.turnId)))
        || backgroundAuthorityKey(record.task) !== job.authorityKey) throw new Error('background_authority_changed');
      // A root is registered once; retrying an uncertain registration must not
      // extend its expiry or redirect it to another session/principal.
      const rows = this.db.prepare(`SELECT id, registration_json, revoked FROM schedule_background_executions
        WHERE app_id = ? AND session_id = ?`).all(job.appId, job.sessionId) as Array<{
          id: string; registration_json: string; revoked: number;
        }>;
      let active = 0;
      for (const row of rows) {
        const old = JSON.parse(row.registration_json) as BackgroundExecutionRegistration;
        // Keep a live root's tombstone even after revoke/expiry: it may not
        // grant itself a new lease by replaying registration in the old turn.
        if (!backgroundPeerBelongsToJob({ ...old, expiresAt: Number.POSITIVE_INFINITY }, old.root)) {
          this.db.prepare('DELETE FROM schedule_background_executions WHERE id = ?').run(row.id);
          retired.push(row.id);
          continue;
        }
        if (old.bootId === job.bootId && old.root.pid === job.root.pid && old.root.procStart === job.root.procStart) {
          throw new Error('background_registration_conflict');
        }
        if (backgroundPeerBelongsToJob({ ...old, expiresAt: Number.POSITIVE_INFINITY }, job.root)
          || backgroundPeerBelongsToJob({ ...job, expiresAt: Number.POSITIVE_INFINITY }, old.root)) {
          throw new Error('background_registration_conflict');
        }
        if (old.expiresAt <= Date.now()) {
          this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE id = ?').run(row.id);
          retired.push(row.id);
        } else if (!row.revoked) active++;
      }
      if (active >= 64) throw new Error('background_registration_conflict');
      this.db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json) VALUES (?, ?, ?, ?, ?)`)
        .run(job.id, job.appId, job.sessionId, job.taskId, JSON.stringify(job));
      this.db.exec('COMMIT;');
      retired.forEach(cleanupBackgroundJobHome);
    } catch (error) { this.db.exec('ROLLBACK;'); throw error; }
  }

  backgroundExecutions(appId: string, sessionId: string): BackgroundExecutionRegistration[] {
    const rows = this.db.prepare(`SELECT j.id, j.registration_json, j.revoked, t.state FROM schedule_background_executions j
      LEFT JOIN schedule_authority_tasks t ON t.app_id = j.app_id AND t.task_id = j.task_id
      WHERE j.app_id = ? AND j.session_id = ?`).all(appId, sessionId) as Array<{
        id: string; registration_json: string; revoked: number; state: string | null;
      }>;
    const active: BackgroundExecutionRegistration[] = [];
    for (const row of rows) {
      const job = JSON.parse(row.registration_json) as BackgroundExecutionRegistration;
      if (row.revoked || !row.state || row.state === 'revoked'
        || !backgroundPeerBelongsToJob(job, job.root)) {
        this.revokeBackgroundExecution(row.id);
      } else active.push(job);
    }
    return active;
  }

  revokeBackgroundExecution(id: string): void {
    this.db.prepare('UPDATE schedule_background_executions SET revoked = 1 WHERE id = ?').run(id);
    cleanupBackgroundJobHome(id);
  }

  getClaimCard(appId: string, taskId: string): ScheduleClaimCardRecord | undefined {
    const row = this.db.prepare(`
      SELECT message_id, chat_id, status, reason, last_turn_id, last_fired_at, created_at, updated_at
      FROM schedule_identity_claim_cards WHERE app_id = ? AND task_id = ?
    `).get(appId, taskId) as Record<string, unknown> | undefined;
    if (!row) return;
    const reason = CLAIM_CARD_REASONS.find(r => r === row.reason);
    return {
      appId,
      taskId,
      messageId: String(row.message_id),
      chatId: String(row.chat_id),
      status: row.status === 'claimed' || row.status === 'resolved' ? row.status : 'pending',
      ...(reason ? { reason } : {}),
      ...(typeof row.last_turn_id === 'string' ? { lastTurnId: row.last_turn_id } : {}),
      ...(typeof row.last_fired_at === 'string' ? { lastFiredAt: row.last_fired_at } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  putClaimCard(record: Omit<ScheduleClaimCardRecord, 'createdAt' | 'updatedAt'>): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO schedule_identity_claim_cards
        (app_id, task_id, message_id, chat_id, status, reason, last_turn_id, last_fired_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_id, task_id) DO UPDATE SET
        created_at = CASE WHEN schedule_identity_claim_cards.message_id = excluded.message_id
          THEN schedule_identity_claim_cards.created_at ELSE excluded.created_at END,
        message_id = excluded.message_id, chat_id = excluded.chat_id, status = excluded.status,
        reason = excluded.reason, last_turn_id = excluded.last_turn_id,
        last_fired_at = excluded.last_fired_at, updated_at = excluded.updated_at
    `).run(
      record.appId, record.taskId, record.messageId, record.chatId, record.status,
      record.reason ?? null, record.lastTurnId ?? null, record.lastFiredAt ?? null, now, now,
    );
  }

  /** Compensation for a direct create whose protected companion setup failed
   * before the operation became externally successful. Delegated grants never
   * use this escape hatch: their consumed receipt/tombstone must survive. */
  rollbackUnpublishedDirectCreate(appId: string, taskId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    let retired: string[] = [];
    try {
      const result = this.db.prepare(`
        DELETE FROM schedule_authority_tasks
        WHERE app_id = ? AND task_id = ? AND kind = 'direct' AND grant_id IS NULL
      `).run(appId, taskId);
      if (Number(result.changes) > 0) {
        this.db.prepare('DELETE FROM schedule_personal_run_authorizations WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('DELETE FROM schedule_task_scopes WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('DELETE FROM schedule_task_definition_hashes WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('DELETE FROM schedule_create_request_definitions WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('DELETE FROM schedule_pending_sidecars WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('DELETE FROM schedule_revoked_delegation_versions WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('DELETE FROM schedule_mutation_audit WHERE app_id=? AND task_id=?').run(appId, taskId);
        this.db.prepare('UPDATE schedule_background_executions SET revoked=1 WHERE app_id=? AND task_id=?').run(appId, taskId);
        retired = this.backgroundJobIds(appId, taskId);
      }
      this.db.exec('COMMIT;');
      retired.forEach(cleanupBackgroundJobHome);
      return Number(result.changes) > 0;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* committed */ }
      throw error;
    }
  }
}
