import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow } from '../../../services/sqlite-compat.js';
import type { EventV1, NativeDeclineReason, NativeOutcomeV1 } from './contract.js';
import { proposalTurnId, type ProposalResult, type ProposalState, type Submission } from './proposal-contract.js';
import { proposalTtl } from './policy.js';

/** Seven days, the retention upstream BotMux uses for turn receipts
 * (CONSUMED_RECEIPT_RETENTION_MS, COMPLETION_PROPOSAL_RETENTION_MS). */
const RETENTION = 7 * 86_400_000;
const MAX_QUEUED = 256;

export type NativeDisposition = 'pending' | 'claimed' | 'eligible' | 'prohibited' | 'delegated' | 'recalled';
export interface NativeRow {
  state: NativeDisposition; chat: string; revision: number; providerAt: number | null; modified: number;
  reason: NativeDeclineReason | null; talk: NativeOutcomeV1['talk'] | null;
}
/** What a decline records besides its state. */
export interface NativeFacts { reason?: NativeDeclineReason; talk?: NativeOutcomeV1['talk'] }
interface StoredEffect { id: string; plugin: string; submission: string; event: string; state: ProposalState; details: string | null; created: number }
type EffectSource = { message: string; chat: string; revision: number } | { reactionMessage: string; chat: string };

const confirmationTupleKey = (delivery: 'appended' | 'started', extra?: Record<string, string>): string =>
  JSON.stringify([
    delivery,
    extra?.sessionId ?? null,
    extra?.workerGeneration !== undefined ? String(extra.workerGeneration) : null,
    extra?.hostTurnId ?? null,
    extra?.dispatchAttempt !== undefined ? String(extra.dispatchAttempt) : null,
  ]);

const pathFor = (dataDir: string, appId: string) => join(dataDir, 'plugin-proposals', digest(appId) + '.sqlite');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const hasProposalStore = (dataDir: string, appId: string) => existsSync(pathFor(dataDir, appId));

export class ProposalStore {
  private readonly db;

  constructor(dataDir: string, appId: string) {
    const path = pathFor(dataDir, appId);
    mkdirSync(join(dataDir, 'plugin-proposals'), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    this.db = openDatabaseSyncOrThrow(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
      `);
      this.db.exec('BEGIN IMMEDIATE');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS native (
          message TEXT PRIMARY KEY, chat TEXT NOT NULL, state TEXT NOT NULL,
          revision INTEGER NOT NULL, modified INTEGER NOT NULL, providerAt INTEGER
        );
        CREATE TABLE IF NOT EXISTS native_recalls (
          message TEXT PRIMARY KEY, chat TEXT NOT NULL, recalled_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS permits (
          plugin TEXT NOT NULL, event_id TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL,
          PRIMARY KEY(plugin,event_id)
        );
        CREATE TABLE IF NOT EXISTS effects (
          id TEXT PRIMARY KEY, plugin TEXT NOT NULL, submission TEXT NOT NULL, event TEXT NOT NULL,
          state TEXT NOT NULL, details TEXT, created INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS effect_state ON effects(state,created);
        CREATE TABLE IF NOT EXISTS effect_expected_executions (
          id TEXT PRIMARY KEY, expected_execution TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS effect_native_sources (
          id TEXT PRIMARY KEY, message TEXT NOT NULL, chat TEXT NOT NULL, revision INTEGER NOT NULL, created INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS effect_native_sources_msg ON effect_native_sources(message,chat);
        CREATE TABLE IF NOT EXISTS reaction_starts (
          chat TEXT NOT NULL, message TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(chat,message)
        );
        CREATE TABLE IF NOT EXISTS pending_delivery_confirmations (
          id TEXT NOT NULL,
          tuple_key TEXT NOT NULL,
          delivery TEXT NOT NULL CHECK(delivery IN ('appended','started')),
          extra TEXT,
          created INTEGER NOT NULL,
          PRIMARY KEY(id, tuple_key)
        );
        DROP TABLE IF EXISTS attachments;
        DROP TABLE IF EXISTS attachment_snapshots;
      `);
      const columns = new Set((this.db.prepare('PRAGMA table_info(native)').all() as Array<{ name: string }>).map(row => row.name));
      if (!columns.has('reason')) this.db.exec('ALTER TABLE native ADD COLUMN reason TEXT');
      if (!columns.has('talk')) this.db.exec('ALTER TABLE native ADD COLUMN talk TEXT');
      // Migrate 8-column effects from intermediate revision back to baseline 7-column schema
      // so older baseline binaries can still execute positional INSERT INTO effects VALUES(...7...).
      const effectColumns = new Set((this.db.prepare('PRAGMA table_info(effects)').all() as Array<{ name: string }>).map(row => row.name));
      if (effectColumns.has('expected_execution')) {
        this.db.exec(`
          INSERT OR REPLACE INTO effect_expected_executions(id, expected_execution)
          SELECT id, expected_execution FROM effects WHERE expected_execution IS NOT NULL;
          CREATE TABLE effects_v7 (
            id TEXT PRIMARY KEY, plugin TEXT NOT NULL, submission TEXT NOT NULL, event TEXT NOT NULL,
            state TEXT NOT NULL, details TEXT, created INTEGER NOT NULL
          );
          INSERT INTO effects_v7(id, plugin, submission, event, state, details, created)
          SELECT id, plugin, submission, event, state, details, created FROM effects ORDER BY rowid;
          DROP TABLE effects;
          ALTER TABLE effects_v7 RENAME TO effects;
          CREATE INDEX IF NOT EXISTS effect_state ON effects(state,created);
        `);
      }
      // Migrate single-column pending_delivery_confirmations(id PK) to tuple-keyed PK(id, tuple_key).
      const pendingCols = new Set((this.db.prepare('PRAGMA table_info(pending_delivery_confirmations)').all() as Array<{ name: string }>).map(row => row.name));
      if (!pendingCols.has('tuple_key')) {
        const legacyRows = this.db.prepare('SELECT id, delivery, extra, created FROM pending_delivery_confirmations').all() as Array<{
          id: string; delivery: 'appended' | 'started'; extra: string | null; created: number;
        }>;
        this.db.exec(`
          CREATE TABLE pending_delivery_confirmations_v2 (
            id TEXT NOT NULL,
            tuple_key TEXT NOT NULL,
            delivery TEXT NOT NULL CHECK(delivery IN ('appended','started')),
            extra TEXT,
            created INTEGER NOT NULL,
            PRIMARY KEY(id, tuple_key)
          );
        `);
        const insertPending = this.db.prepare('INSERT OR REPLACE INTO pending_delivery_confirmations_v2(id, tuple_key, delivery, extra, created) VALUES(?,?,?,?,?)');
        for (const r of legacyRows) {
          let extra: Record<string, string> | undefined;
          if (r.extra) { try { extra = JSON.parse(r.extra) as Record<string, string>; } catch { /* keep raw */ } }
          insertPending.run(r.id, confirmationTupleKey(r.delivery, extra), r.delivery, r.extra, r.created);
        }
        this.db.exec(`
          DROP TABLE pending_delivery_confirmations;
          ALTER TABLE pending_delivery_confirmations_v2 RENAME TO pending_delivery_confirmations;
        `);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* not in transaction */ }
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  native(message: string): NativeRow | undefined {
    return this.db.prepare('SELECT state,chat,revision,providerAt,modified,reason,talk FROM native WHERE message=?')
      .get(message) as NativeRow | undefined;
  }

  /**
   * Start a native decision for a receive or an edit and return its revision.
   * The decision with the highest revision is the one that counts.
   *
   * An edit that arrives while another decision is still pending does not
   * take over: the pending decision settles for the message, and the edit
   * gets `owner: false`. Before, the edit bumped the revision, the receive
   * could then no longer settle, and the edit settled from a state that was
   * still pending, so a quickly edited message stayed undelegable for good.
   */
  beginNative(message: string, chat: string, now: number, kind: 'receive' | 'edit' = 'receive'):
    { revision: number; owner: boolean; previous?: Pick<NativeRow, 'state' | 'reason' | 'talk'> } | undefined {
    return this.transaction(() => {
      const previous = this.native(message);
      if (kind === 'edit' && previous?.state === 'pending') return { revision: previous.revision, owner: false };
      this.db.prepare(`
        INSERT INTO native(message,chat,state,revision,modified,providerAt) VALUES (?,?,'pending',0,?,NULL)
        ON CONFLICT(message) DO UPDATE SET state='pending',revision=native.revision+1,modified=excluded.modified,providerAt=NULL
        WHERE native.state NOT IN ('claimed','delegated','recalled')
      `).run(message, chat, now);
      const row = this.native(message);
      if (row?.state !== 'pending') return;
      return { revision: row.revision, owner: true,
        ...(previous ? { previous: { state: previous.state, reason: previous.reason, talk: previous.talk } } : {}) };
    });
  }

  settleNative(message: string, state: 'claimed' | 'eligible' | 'prohibited', now: number, revision?: number, providerAt?: number,
    facts: NativeFacts = {}): void {
    this.db.prepare(`UPDATE native SET state=?,modified=?,providerAt=?,reason=?,talk=? WHERE message=? AND state NOT IN ('claimed','delegated','recalled')
      AND (? IS NULL OR revision=?)`).run(state, now, providerAt ?? null, state === 'claimed' ? null : facts.reason ?? null,
      facts.talk ?? null, message, revision ?? null, revision ?? null);
  }

  claimNative(message: string, now: number): boolean {
    return this.transaction(() => {
      const state = this.native(message)?.state;
      if (state === 'delegated' || state === 'recalled') return false;
      if (state && state !== 'claimed') this.settleNative(message, 'claimed', now);
      return true;
    });
  }

  recall(message: string, chat: string, now: number): void {
    this.transaction(() => {
      const current = this.native(message);
      if (current && current.chat !== chat) return;
      if (current?.state === 'claimed') return;
      if (current?.state === 'delegated') {
        const pendingWrite = this.db.prepare(`
          SELECT 1 AS present FROM effect_native_sources s
          JOIN effects e ON e.id = s.id
          WHERE s.message=? AND s.chat=? AND e.state='running'
          LIMIT 1
        `).get(message, chat);
        if (!pendingWrite) return;
        this.db.prepare(`
          UPDATE native SET state='recalled',revision=native.revision+1,modified=?
          WHERE message=? AND chat=? AND state='delegated'
        `).run(now, message, chat);
        this.db.prepare('INSERT OR REPLACE INTO native_recalls(message,chat,recalled_at) VALUES(?,?,?)')
          .run(message, chat, now);
        return;
      }
      this.db.prepare(`
        INSERT INTO native(message,chat,state,revision,modified,providerAt) VALUES (?,?,'recalled',0,?,NULL)
        ON CONFLICT(message) DO UPDATE SET state='recalled',revision=native.revision+1,modified=excluded.modified
        WHERE native.chat=excluded.chat AND native.state NOT IN ('claimed','delegated')
      `).run(message, chat, now);
      this.db.prepare('INSERT OR REPLACE INTO native_recalls(message,chat,recalled_at) VALUES(?,?,?)')
        .run(message, chat, now);
    });
  }

  isSourceRevoked(_id: string, source: EffectSource): boolean {
    if (!('message' in source)) return false;
    const recalled = this.db.prepare('SELECT 1 AS present FROM native_recalls WHERE message=? AND chat=?')
      .get(source.message, source.chat);
    if (recalled) return true;
    const current = this.native(source.message);
    if (!current || current.chat !== source.chat) return true;
    return current.state !== 'delegated' || current.revision !== source.revision;
  }

  permit(plugin: string, event: EventV1, now: number): void {
    const ttl = proposalTtl();
    if (event.receivedAt + ttl <= now) return;
    this.db.prepare('INSERT OR IGNORE INTO permits VALUES(?,?,?,?)')
      .run(plugin, event.id, JSON.stringify(event), event.receivedAt + ttl);
  }

  enqueue(plugin: string, submission: Submission, now: number): ProposalResult {
    const id = digest(JSON.stringify([plugin, submission.eventId, submission.proposal.key]));
    const body = JSON.stringify(submission);
    return this.transaction(() => {
      const prior = this.db.prepare('SELECT * FROM effects WHERE id=?').get(id) as StoredEffect | undefined;
      if (prior) return prior.submission === body ? this.result(prior) : { id, state: 'conflict' };
      const permit = this.db.prepare('SELECT body FROM permits WHERE plugin=? AND event_id=? AND expires>?')
        .get(plugin, submission.eventId, now) as { body: string } | undefined;
      if (!permit) return { id, state: 'denied' };
      const count = this.db.prepare("SELECT count(*) AS count FROM effects WHERE state IN ('queued','running')").get() as { count: number };
      if (count.count >= MAX_QUEUED) throw new Error('event_proposal_outbox_full');
      this.db.prepare("INSERT INTO effects(id,plugin,submission,event,state,details,created) VALUES(?,?,?,?,'queued',NULL,?)").run(id, plugin, body, permit.body, now);
      return { id, state: 'queued' };
    });
  }

  private result(row: StoredEffect): ProposalResult {
    return { id: row.id, state: row.state, ...(row.details ? { details: JSON.parse(row.details) } : {}) };
  }

  pending(limit: number) {
    return (this.db.prepare("SELECT * FROM effects WHERE state='queued' ORDER BY created,rowid LIMIT ?")
      .all(limit) as unknown as StoredEffect[]).map(row => ({
        id: row.id, plugin: row.plugin, proposal: (JSON.parse(row.submission) as Submission).proposal,
        event: JSON.parse(row.event) as EventV1,
      }));
  }

  beginEffect(id: string, source?: EffectSource): boolean {
    return this.transaction(() => {
      const state = this.db.prepare('SELECT state,created FROM effects WHERE id=?').get(id) as { state: ProposalState; created: number } | undefined;
      if (state?.state !== 'queued') return false;
      if (source && 'reactionMessage' in source && !this.db.prepare(
        'INSERT OR IGNORE INTO reaction_starts VALUES (?,?,?)',
      ).run(source.chat, source.reactionMessage, state.created).changes) return false;
      if (source && 'message' in source) {
        const recalled = this.db.prepare('SELECT 1 AS present FROM native_recalls WHERE message=? AND chat=?')
          .get(source.message, source.chat);
        if (recalled) return false;
        if (!this.db.prepare(`
          UPDATE native SET state='delegated'
          WHERE message=? AND chat=? AND state='eligible' AND revision=?
        `).run(source.message, source.chat, source.revision).changes) return false;
        this.db.prepare('INSERT OR REPLACE INTO effect_native_sources(id,message,chat,revision,created) VALUES(?,?,?,?,?)')
          .run(id, source.message, source.chat, source.revision, state.created);
      }
      this.db.prepare("UPDATE effects SET state='running' WHERE id=?").run(id);
      return true;
    });
  }

  private getExpectedExecutionRaw(id: string): string | null {
    const row = this.db.prepare('SELECT expected_execution FROM effect_expected_executions WHERE id=?')
      .get(id) as { expected_execution?: string | null } | undefined;
    return typeof row?.expected_execution === 'string' ? row.expected_execution : null;
  }

  private matchesConfirmationTuple(
    proposalId: string,
    expectedRaw: string | null | undefined,
    details: Record<string, string>,
    delivery: 'appended' | 'started',
    extra?: Record<string, string>,
  ): boolean {
    let expected: Record<string, string | number> | undefined;
    if (expectedRaw) {
      try { expected = JSON.parse(expectedRaw) as Record<string, string | number>; } catch { /* ignore */ }
    }
    const expectedHostTurnId = (typeof expected?.turnId === 'string' && expected.turnId)
      || details.expectedHostTurnId
      || (details.expectedExecutionKey ? details.expectedExecutionKey.split('#')[0] : undefined)
      || (typeof expected?.executionKey === 'string' ? expected.executionKey.split('#')[0] : undefined);
    const expectedSessionId = (typeof expected?.sessionId === 'string' && expected.sessionId)
      || details.expectedSessionId
      || (delivery === 'started' ? details.sessionId : undefined);
    const expectedWorkerGen = expected?.workerGeneration !== undefined
      ? String(expected.workerGeneration)
      : details.expectedWorkerGeneration;
    const expectedAttempt = expected?.dispatchAttempt !== undefined
      ? String(expected.dispatchAttempt)
      : (details.expectedDispatchAttempt !== undefined
        ? String(details.expectedDispatchAttempt)
        : (details.expectedExecutionKey?.includes('#') ? details.expectedExecutionKey.split('#')[1] : undefined)
          || (typeof expected?.executionKey === 'string' && expected.executionKey.includes('#') ? expected.executionKey.split('#')[1] : undefined));
    const actualHostTurnId = typeof extra?.hostTurnId === 'string' && extra.hostTurnId ? extra.hostTurnId : undefined;
    const actualSessionId = typeof extra?.sessionId === 'string' && extra.sessionId ? extra.sessionId : undefined;
    const actualWorkerGen = extra?.workerGeneration !== undefined && extra.workerGeneration !== ''
      ? String(extra.workerGeneration)
      : undefined;
    const actualAttempt = extra?.dispatchAttempt !== undefined && extra.dispatchAttempt !== ''
      ? String(extra.dispatchAttempt)
      : undefined;

    if (delivery === 'appended') {
      if (!expectedHostTurnId && !expectedSessionId && expectedWorkerGen === undefined && expectedAttempt === undefined) {
        return false;
      }
      if (actualHostTurnId !== expectedHostTurnId) return false;
      if (actualSessionId !== expectedSessionId) return false;
      if (actualWorkerGen !== expectedWorkerGen) return false;
      if (actualAttempt !== expectedAttempt) return false;
      return true;
    }

    // Independent start verifies the proposal's own dispatch identity.
    const ownTurnId = (typeof details.turnId === 'string' && details.turnId) ? details.turnId : proposalTurnId(proposalId);
    if (actualHostTurnId !== ownTurnId) return false;
    if (expectedSessionId !== undefined && actualSessionId !== expectedSessionId) return false;
    const startedExpectedGen = expected?.workerGeneration !== undefined
      ? String(expected.workerGeneration)
      : (details.workerGeneration !== undefined ? String(details.workerGeneration) : undefined);
    const startedExpectedAttempt = expected?.dispatchAttempt !== undefined
      ? String(expected.dispatchAttempt)
      : (details.dispatchAttempt !== undefined ? String(details.dispatchAttempt) : undefined);
    if (startedExpectedGen !== undefined && actualWorkerGen !== startedExpectedGen) return false;
    if (startedExpectedAttempt !== undefined && actualAttempt !== startedExpectedAttempt) return false;
    return true;
  }

  /** Return a confirmed pre-write execution switch back to queued so the next
   *  drain recomputes its delivery plan against the new active execution.
   *  If the original message was recalled in the meantime, terminate as denied. */
  requeue(id: string, source?: EffectSource): boolean {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT state,created FROM effects WHERE id=?').get(id) as { state: ProposalState; created: number } | undefined;
      if (row?.state !== 'running') return false;
      const recordedSource = this.db.prepare('SELECT message,chat,revision FROM effect_native_sources WHERE id=?')
        .get(id) as { message: string; chat: string; revision: number } | undefined;
      const effectiveSource: EffectSource | undefined = source ?? recordedSource;
      this.db.prepare('DELETE FROM effect_expected_executions WHERE id=?').run(id);
      this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(id);
      this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
      if (effectiveSource && 'message' in effectiveSource && this.isSourceRevoked(id, effectiveSource)) {
        this.db.prepare("UPDATE effects SET state='denied',details=? WHERE id=?")
          .run(JSON.stringify({ reason: 'message_recalled' }), id);
        return false;
      }
      this.db.prepare("UPDATE effects SET state='queued',details=NULL WHERE id=?").run(id);
      if (effectiveSource && 'message' in effectiveSource) {
        this.db.prepare(`
          UPDATE native SET state='eligible'
          WHERE message=? AND chat=? AND state='delegated' AND revision=?
        `).run(effectiveSource.message, effectiveSource.chat, effectiveSource.revision);
      } else if (effectiveSource && 'reactionMessage' in effectiveSource) {
        this.db.prepare('DELETE FROM reaction_starts WHERE chat=? AND message=? AND created=?')
          .run(effectiveSource.chat, effectiveSource.reactionMessage, row.created);
      }
      return true;
    });
  }

  recordExpectedExecution(id: string, expected: Record<string, string | number | undefined>): void {
    const cleaned = Object.fromEntries(Object.entries(expected).filter(([, v]) => v !== undefined));
    if (Object.keys(cleaned).length === 0) return;
    this.transaction(() => {
      const row = this.db.prepare("SELECT state FROM effects WHERE id=? AND state IN ('queued','running','accepted')").get(id);
      if (!row) return;
      this.db.prepare(`
        INSERT INTO effect_expected_executions(id,expected_execution) VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET expected_execution=excluded.expected_execution
      `).run(id, JSON.stringify(cleaned));
    });
  }

  finish(id: string, state: ProposalState, details?: ProposalResult['details']): void {
    this.transaction(() => {
      const row = this.db.prepare("SELECT state FROM effects WHERE id=? AND state IN ('queued','running')")
        .get(id) as { state: ProposalState } | undefined;
      if (!row) return;
      this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(id);
      let expectedRaw = this.getExpectedExecutionRaw(id);
      let merged: Record<string, string> | undefined = details ? { ...details } : undefined;
      if (state === 'accepted') {
        const base = merged ?? {};
        if (!expectedRaw) {
          const derived: Record<string, string | number> = {};
          if (base.expectedSessionId) derived.sessionId = base.expectedSessionId;
          if (base.expectedWorkerGeneration !== undefined) derived.workerGeneration = base.expectedWorkerGeneration;
          if (base.expectedHostTurnId) derived.turnId = base.expectedHostTurnId;
          if (base.expectedDispatchAttempt !== undefined) derived.dispatchAttempt = base.expectedDispatchAttempt;
          if (base.expectedExecutionKey) derived.executionKey = base.expectedExecutionKey;
          if (Object.keys(derived).length > 0) {
            expectedRaw = JSON.stringify(derived);
            this.db.prepare(`
              INSERT INTO effect_expected_executions(id,expected_execution) VALUES(?,?)
              ON CONFLICT(id) DO UPDATE SET expected_execution=excluded.expected_execution
            `).run(id, expectedRaw);
          }
        }
        const pendingRows = this.db.prepare(
          'SELECT delivery,extra FROM pending_delivery_confirmations WHERE id=? ORDER BY created ASC, tuple_key ASC',
        ).all(id) as Array<{ delivery: 'appended' | 'started'; extra: string | null }>;
        if (!base.delivery) {
          for (const pending of pendingRows) {
            const extra = pending.extra ? JSON.parse(pending.extra) as Record<string, string> : undefined;
            if (this.matchesConfirmationTuple(id, expectedRaw, base, pending.delivery, extra)) {
              merged = { ...base, ...(extra ?? {}), delivery: pending.delivery };
              break;
            }
          }
        }
        this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
      } else {
        this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
        this.db.prepare('DELETE FROM effect_expected_executions WHERE id=?').run(id);
      }
      this.db.prepare("UPDATE effects SET state=?,details=? WHERE id=? AND state IN ('queued','running')")
        .run(state, merged ? JSON.stringify(merged) : null, id);
    });
  }

  /** Record a native delivery receipt (`appended`/`started`) once the worker
   *  confirms consumption. Buffers early confirmations keyed by execution tuple
   *  so wrong-host confirmations never overwrite a valid early confirmation. */
  confirmDelivery(id: string, delivery: 'appended' | 'started', extra?: Record<string, string>): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT state,details FROM effects WHERE id=?')
        .get(id) as { state: ProposalState; details: string | null } | undefined;
      if (!row) return;
      const expectedRaw = this.getExpectedExecutionRaw(id);
      if (row.state === 'queued' || row.state === 'running') {
        if ((expectedRaw || delivery === 'started')
          && !this.matchesConfirmationTuple(id, expectedRaw, {}, delivery, extra)) return;
        const tupleKey = confirmationTupleKey(delivery, extra);
        this.db.prepare(`
          INSERT INTO pending_delivery_confirmations(id,tuple_key,delivery,extra,created) VALUES(?,?,?,?,?)
          ON CONFLICT(id,tuple_key) DO UPDATE SET extra=excluded.extra,created=excluded.created
        `).run(id, tupleKey, delivery, extra ? JSON.stringify(extra) : null, Date.now());
        return;
      }
      if (row.state !== 'accepted') return;
      const existing = row.details ? JSON.parse(row.details) as Record<string, string> : {};
      if (existing.delivery) return;
      if (!this.matchesConfirmationTuple(id, expectedRaw, existing, delivery, extra)) return;
      const next = { ...existing, ...(extra ?? {}), delivery };
      this.db.prepare("UPDATE effects SET details=? WHERE id=? AND state='accepted'")
        .run(JSON.stringify(next), id);
    });
  }

  recover(): void {
    this.transaction(() => {
      // Reconcile any running effects that already persisted their expected
      // execution tuple and received a matching native confirmation before crash.
      const runningRows = this.db.prepare(`
        SELECT e.id, x.expected_execution
        FROM effects e
        LEFT JOIN effect_expected_executions x ON x.id = e.id
        WHERE e.state='running'
      `).all() as Array<{ id: string; expected_execution: string | null }>;
      for (const row of runningRows) {
        if (!row.expected_execution) continue;
        const pendingRows = this.db.prepare(
          'SELECT delivery,extra FROM pending_delivery_confirmations WHERE id=? ORDER BY created ASC, tuple_key ASC',
        ).all(row.id) as Array<{ delivery: 'appended' | 'started'; extra: string | null }>;
        for (const pending of pendingRows) {
          const extra = pending.extra ? JSON.parse(pending.extra) as Record<string, string> : undefined;
          if (this.matchesConfirmationTuple(row.id, row.expected_execution, {}, pending.delivery, extra)) {
            const details = { ...(extra ?? {}), delivery: pending.delivery };
            this.db.prepare("UPDATE effects SET state='accepted',details=? WHERE id=? AND state='running'")
              .run(JSON.stringify(details), row.id);
            this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(row.id);
            this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(row.id);
            break;
          }
        }
      }
      // Remaining running effects may have written externally before receipt commit.
      // Never auto-retry them; a queued command never crossed that boundary.
      this.db.exec("UPDATE effects SET state='unknown' WHERE state='running'");
      this.db.exec('DELETE FROM effect_native_sources');
      this.db.exec("UPDATE native SET state='prohibited',reason='host_restart' WHERE state='pending'");
    });
  }

  prune(now: number): void {
    this.db.prepare('DELETE FROM permits WHERE expires<=?').run(now);
    this.db.prepare("DELETE FROM effects WHERE created<? AND state NOT IN ('queued','running')").run(now - RETENTION);
    this.db.prepare('DELETE FROM effect_expected_executions WHERE NOT EXISTS (SELECT 1 FROM effects WHERE effects.id = effect_expected_executions.id)').run();
    this.db.prepare('DELETE FROM effect_native_sources WHERE created<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM native WHERE modified<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM native_recalls WHERE recalled_at<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM reaction_starts WHERE created<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE created<?').run(now - RETENTION);
  }
}
