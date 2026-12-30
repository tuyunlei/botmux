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
export type EffectSource = { message: string; chat: string; revision: number } | { reactionEventId: string; chat: string };

interface ExpectedIdentityFields {
  sessionId?: string;
  workerGeneration?: number | string;
  turnId?: string;
  dispatchAttempt?: number | string;
  executionKey?: string;
}
interface StoredExpectedExecution {
  host?: ExpectedIdentityFields;
  self?: ExpectedIdentityFields;
}

const parseExpectedScopes = (raw: string | null | undefined): StoredExpectedExecution => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const hasNested = ('host' in parsed && parsed.host !== undefined && typeof parsed.host === 'object')
      || ('self' in parsed && parsed.self !== undefined && typeof parsed.self === 'object');
    if (hasNested) {
      return {
        ...(parsed.host && typeof parsed.host === 'object' ? { host: parsed.host as ExpectedIdentityFields } : {}),
        ...(parsed.self && typeof parsed.self === 'object' ? { self: parsed.self as ExpectedIdentityFields } : {}),
      };
    }
    // Legacy flat rows written by b83adc04f / 17c522d53 represent the append host tuple.
    return { host: parsed as ExpectedIdentityFields };
  } catch {
    return {};
  }
};

const cleanIdentityFields = (fields: Record<string, string | number | undefined> | undefined): ExpectedIdentityFields | undefined => {
  if (!fields) return undefined;
  const cleaned = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as ExpectedIdentityFields;
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
};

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
        CREATE TABLE IF NOT EXISTS reaction_event_starts (
          chat TEXT NOT NULL, event_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(chat,event_id)
        );
        CREATE TABLE IF NOT EXISTS pending_delivery_confirmations (
          id TEXT PRIMARY KEY,
          delivery TEXT NOT NULL CHECK(delivery IN ('appended','started')),
          extra TEXT,
          created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_delivery_confirmation_tuples (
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
          -- Keep row order and existing reaction triggers/views intact.
          ALTER TABLE effects DROP COLUMN expected_execution;
        `);
      }
      this.installReactionLocks();
      // Restore legacy single-key pending_delivery_confirmations(id PK) if an intermediate
      // build (17c522d53) altered it to (id, tuple_key), keeping tuple-keyed entries in
      // pending_delivery_confirmation_tuples so b83adc04f ON CONFLICT(id) stays compatible.
      const pendingCols = new Set((this.db.prepare('PRAGMA table_info(pending_delivery_confirmations)').all() as Array<{ name: string }>).map(row => row.name));
      if (pendingCols.has('tuple_key')) {
        const tupleRows = this.db.prepare('SELECT id, tuple_key, delivery, extra, created FROM pending_delivery_confirmations').all() as Array<{
          id: string; tuple_key: string; delivery: 'appended' | 'started'; extra: string | null; created: number;
        }>;
        const insertTuple = this.db.prepare(
          'INSERT OR REPLACE INTO pending_delivery_confirmation_tuples(id, tuple_key, delivery, extra, created) VALUES(?,?,?,?,?)',
        );
        for (const r of tupleRows) {
          insertTuple.run(r.id, r.tuple_key, r.delivery, r.extra, r.created);
        }
        this.db.exec(`
          DROP TABLE pending_delivery_confirmations;
          CREATE TABLE pending_delivery_confirmations (
            id TEXT PRIMARY KEY,
            delivery TEXT NOT NULL CHECK(delivery IN ('appended','started')),
            extra TEXT,
            created INTEGER NOT NULL
          );
        `);
      }
      this.importLegacyPendingConfirmations();
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* not in transaction */ }
      this.db.close();
      throw error;
    }
  }

  /** Both generations claim through the same queued -> running transition.
   * Keep the old three-column table as a projection for older connections,
   * never as an admission check for new code. Install and backfill atomically. */
  private installReactionLocks(): void {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='reaction_claim'").get()) return;
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS reaction_card ON effects(
        json_extract(event,'$.scope.id'),json_extract(event,'$.data.messageId'),created
      ) WHERE json_extract(event,'$.kind')='reaction.created';

      -- A legacy batch has one timestamp. A denied sibling is evidence only
      -- if none of the candidates can be identified as an actual attempt.
      WITH candidates AS (
        SELECT r.chat,r.message,r.created,json_extract(e.event,'$.id') AS event_id,
          e.state IN ('accepted','running','in_flight','unknown') AS attempted
        FROM reaction_starts r JOIN effects e ON e.created=r.created
          AND json_extract(e.event,'$.scope.id')=r.chat
          AND json_extract(e.event,'$.data.messageId')=r.message
        WHERE json_extract(e.event,'$.kind')='reaction.created' AND e.state!='queued'
      ), ranked AS (
        SELECT *,max(attempted) OVER (PARTITION BY chat,message) AS strongest FROM candidates
      )
      INSERT OR IGNORE INTO reaction_event_starts(chat,event_id,created)
        SELECT chat,event_id,created FROM ranked WHERE attempted=strongest;

      -- An intermediate build kept only event locks. Restore its rollback
      -- protection too, expiring a card with its last outstanding click.
      CREATE VIEW IF NOT EXISTS locked_reaction_cards AS
        SELECT s.chat,json_extract(e.event,'$.data.messageId') AS message,s.created
        FROM effects e JOIN reaction_event_starts s
          ON s.chat=json_extract(e.event,'$.scope.id') AND s.event_id=json_extract(e.event,'$.id')
          AND s.created=e.created
        WHERE json_extract(e.event,'$.kind')='reaction.created';
      INSERT INTO reaction_starts(chat,message,created)
        SELECT chat,message,max(created) FROM locked_reaction_cards GROUP BY chat,message
        ON CONFLICT(chat,message) DO UPDATE SET created=max(created,excluded.created);

      CREATE TRIGGER reaction_claim AFTER UPDATE OF state ON effects
      WHEN OLD.state='queued' AND NEW.state='running' AND json_extract(NEW.event,'$.kind')='reaction.created'
      BEGIN
        INSERT OR IGNORE INTO reaction_event_starts VALUES
          (json_extract(NEW.event,'$.scope.id'),json_extract(NEW.event,'$.id'),NEW.created);
        INSERT INTO reaction_starts VALUES
          (json_extract(NEW.event,'$.scope.id'),json_extract(NEW.event,'$.data.messageId'),NEW.created)
          ON CONFLICT(chat,message) DO UPDATE SET created=max(created,excluded.created);
      END;
      CREATE TRIGGER reaction_release AFTER UPDATE OF state ON effects
      WHEN OLD.state='running' AND NEW.state='queued' AND json_extract(NEW.event,'$.kind')='reaction.created'
      BEGIN
        DELETE FROM reaction_event_starts WHERE chat=json_extract(OLD.event,'$.scope.id')
          AND event_id=json_extract(OLD.event,'$.id') AND created=OLD.created;
        DELETE FROM reaction_starts WHERE chat=json_extract(OLD.event,'$.scope.id')
          AND message=json_extract(OLD.event,'$.data.messageId') AND created=OLD.created;
      END;
      -- An old requeue also deletes by card and time. A different click,
      -- even one claimed in the same millisecond, must keep its protection.
      CREATE TRIGGER reaction_keep_siblings AFTER DELETE ON reaction_starts BEGIN
        INSERT INTO reaction_starts SELECT chat,message,max(created) FROM locked_reaction_cards
          WHERE chat=OLD.chat AND message=OLD.message GROUP BY chat,message;
      END;
    `);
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

  isRecalled(message: string, chat: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM native_recalls WHERE message=? AND chat=?').get(message, chat);
  }

  delegationRevoked(source: Extract<EffectSource, { message: string }>): boolean {
    if (this.isRecalled(source.message, source.chat)) return true;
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

  /** A pull covers the whole plugin. Only advertise a common capability for
   * currently delegable message scopes, including after a daemon restart. */
  pendingMessageScopes(plugin: string, now: number): Array<{ chat: string; type: string }> {
    return this.db.prepare(`SELECT DISTINCT n.chat AS chat, json_extract(p.body,'$.providerType') AS type
      FROM permits p JOIN native n ON n.message=json_extract(p.body,'$.subject.id')
      WHERE p.plugin=? AND p.expires>? AND n.state IN ('eligible','delegated')
        AND json_extract(p.body,'$.source.kind')='feishu' AND json_extract(p.body,'$.provenance')='live'
        AND json_extract(p.body,'$.kind') IN ('message.received','message.updated')
        AND coalesce(json_extract(p.body,'$.data.chatType'),'group')='group'
        AND n.chat=json_extract(p.body,'$.scope.id') AND n.revision=json_extract(p.body,'$.nativeRevision')
        AND json_extract(p.body,'$.nativeDisposition')='eligible'
        AND json_extract(p.body,'$.subject.kind')='message' AND json_extract(p.body,'$.scope.kind')='chat'`)
      .all(plugin, now) as Array<{ chat: string; type: string }>;
  }

  // A reaction permit names the clicked message, which need not have gone
  // through native admission (it may even be the bot's own answer).
  pendingReactionChats(plugin: string, now: number): string[] {
    return (this.db.prepare(`SELECT DISTINCT json_extract(body,'$.scope.id') AS chat FROM permits
      WHERE plugin=? AND expires>? AND json_extract(body,'$.kind')='reaction.created'
        AND json_extract(body,'$.scope.kind')='chat' AND json_extract(body,'$.reactionStartEligible')=1
        AND json_extract(body,'$.reactionTargetMode')='location'
        AND coalesce(json_extract(body,'$.data.target.chatType'),'group')='group'`)
      .all(plugin, now) as Array<{ chat: string }>).map(row => row.chat);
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
      const state = this.db.prepare(`
        SELECT state,created,json_extract(event,'$.kind') AS kind,json_extract(event,'$.id') AS eventId,
          json_extract(event,'$.scope.id') AS chat FROM effects WHERE id=?
      `).get(id) as { state: ProposalState; created: number; kind: string; eventId: string; chat: string } | undefined;
      if (state?.state !== 'queued') return false;
      // BEGIN IMMEDIATE serializes this check with the claim trigger, even
      // when the other writer still only knows about card-level locks.
      if (state.kind === 'reaction.created') {
        if (!source || !('reactionEventId' in source)
          || state.chat !== source.chat || state.eventId !== source.reactionEventId) return false;
        if (this.db.prepare('SELECT 1 FROM reaction_event_starts WHERE chat=? AND event_id=?')
          .get(state.chat, state.eventId)) return false;
      }
      if (source && 'message' in source) {
        if (this.isRecalled(source.message, source.chat)) return false;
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

  private importLegacyPendingConfirmations(): void {
    const legacyRows = this.db.prepare('SELECT id, delivery, extra, created FROM pending_delivery_confirmations').all() as Array<{
      id: string; delivery: 'appended' | 'started'; extra: string | null; created: number;
    }>;
    if (legacyRows.length === 0) return;
    const insertTuple = this.db.prepare(
      'INSERT OR IGNORE INTO pending_delivery_confirmation_tuples(id, tuple_key, delivery, extra, created) VALUES(?,?,?,?,?)',
    );
    const deleteLegacy = this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?');
    for (const r of legacyRows) {
      let extra: Record<string, string> | undefined;
      if (r.extra) { try { extra = JSON.parse(r.extra) as Record<string, string>; } catch { /* keep raw */ } }
      insertTuple.run(r.id, confirmationTupleKey(r.delivery, extra), r.delivery, r.extra, r.created);
      deleteLegacy.run(r.id);
    }
  }

  private matchesConfirmationTuple(
    proposalId: string,
    expectedRaw: string | null | undefined,
    details: Record<string, string>,
    delivery: 'appended' | 'started',
    extra?: Record<string, string>,
  ): boolean {
    const scopes = parseExpectedScopes(expectedRaw);
    const actualHostTurnId = typeof extra?.hostTurnId === 'string' && extra.hostTurnId ? extra.hostTurnId : undefined;
    const actualSessionId = typeof extra?.sessionId === 'string' && extra.sessionId ? extra.sessionId : undefined;
    const actualWorkerGen = extra?.workerGeneration !== undefined && extra.workerGeneration !== ''
      ? String(extra.workerGeneration)
      : undefined;
    const actualAttempt = extra?.dispatchAttempt !== undefined && extra.dispatchAttempt !== ''
      ? String(extra.dispatchAttempt)
      : undefined;

    if (delivery === 'appended') {
      const host = scopes.host;
      // Native routing has no fixed host turn. The live worker reports the
      // actual absorbing turn (also for an idle batch). Require the exact
      // proposal dispatch and generation; never relax an explicit target.
      const self = scopes.self;
      if (!host && self?.turnId === proposalTurnId(proposalId) && self.sessionId && self.workerGeneration !== undefined
        && actualSessionId === self.sessionId && actualWorkerGen === String(self.workerGeneration)
        && actualHostTurnId && actualHostTurnId !== self.turnId
        && this.db.prepare(`SELECT 1 FROM effects WHERE id=?
          AND json_extract(submission,'$.proposal.kind')='start'
          AND json_extract(submission,'$.proposal.delivery')='append'
          AND json_extract(submission,'$.proposal.target')='{}'`).get(proposalId)) return true;
      const expectedHostTurnId = (typeof host?.turnId === 'string' && host.turnId)
        || details.expectedHostTurnId
        || (details.expectedExecutionKey ? details.expectedExecutionKey.split('#')[0] : undefined)
        || (typeof host?.executionKey === 'string' ? host.executionKey.split('#')[0] : undefined);
      const expectedSessionId = (typeof host?.sessionId === 'string' && host.sessionId)
        || details.expectedSessionId;
      const expectedWorkerGen = host?.workerGeneration !== undefined
        ? String(host.workerGeneration)
        : details.expectedWorkerGeneration;
      const expectedAttempt = host?.dispatchAttempt !== undefined
        ? String(host.dispatchAttempt)
        : (details.expectedDispatchAttempt !== undefined
          ? String(details.expectedDispatchAttempt)
          : (details.expectedExecutionKey?.includes('#') ? details.expectedExecutionKey.split('#')[1] : undefined)
            || (typeof host?.executionKey === 'string' && host.executionKey.includes('#') ? host.executionKey.split('#')[1] : undefined));
      if (!expectedHostTurnId && !expectedSessionId && expectedWorkerGen === undefined && expectedAttempt === undefined) {
        return false;
      }
      if (actualHostTurnId !== expectedHostTurnId) return false;
      if (actualSessionId !== expectedSessionId) return false;
      if (actualWorkerGen !== expectedWorkerGen) return false;
      if (actualAttempt !== expectedAttempt) return false;
      return true;
    }

    // Independent start verifies strictly the proposal's own dispatch identity
    // (`scopes.self`), never falling back to the append host's generation or attempt.
    const self = scopes.self;
    const ownTurnId = (typeof self?.turnId === 'string' && self.turnId)
      || (typeof details.turnId === 'string' && details.turnId ? details.turnId : proposalTurnId(proposalId));
    if (actualHostTurnId !== ownTurnId) return false;
    const selfSessionId = (typeof self?.sessionId === 'string' && self.sessionId)
      || (typeof details.sessionId === 'string' && details.sessionId ? details.sessionId : undefined);
    const selfWorkerGen = self?.workerGeneration !== undefined
      ? String(self.workerGeneration)
      : (details.workerGeneration !== undefined ? String(details.workerGeneration) : undefined);
    const selfAttempt = self?.dispatchAttempt !== undefined
      ? String(self.dispatchAttempt)
      : (details.dispatchAttempt !== undefined ? String(details.dispatchAttempt) : undefined);
    if (selfSessionId !== undefined && actualSessionId !== selfSessionId) return false;
    if (selfWorkerGen !== undefined && actualWorkerGen !== selfWorkerGen) return false;
    if (actualAttempt !== selfAttempt) return false;
    return true;
  }

  // A matching worker receipt outranks a lost or negative queue acknowledgement.
  private settleConfirmed(id: string, expected: string | null): boolean {
    if (!expected) return false;
    const scopes = parseExpectedScopes(expected);
    const pendingRows = this.db.prepare(
      'SELECT delivery,extra FROM pending_delivery_confirmation_tuples WHERE id=? ORDER BY created ASC, tuple_key ASC',
    ).all(id) as Array<{ delivery: 'appended' | 'started'; extra: string | null }>;
    for (const pending of pendingRows) {
      if (pending.delivery === 'started' && !scopes.self?.sessionId) continue;
      const extra = pending.extra ? JSON.parse(pending.extra) as Record<string, string> : undefined;
      if (this.matchesConfirmationTuple(id, expected, {}, pending.delivery, extra)) {
        const details = { ...(extra ?? {}), delivery: pending.delivery };
        this.db.prepare("UPDATE effects SET state='accepted',details=? WHERE id=? AND state='running'")
          .run(JSON.stringify(details), id);
        this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE id=?').run(id);
        this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
        this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(id);
        return true;
      }
    }
    return false;
  }

  /** Return a confirmed pre-write execution switch back to queued so the next
   *  drain recomputes its delivery plan against the new active execution.
   *  If the original message was recalled in the meantime, terminate as denied. */
  requeue(id: string, source?: EffectSource): boolean {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT state FROM effects WHERE id=?').get(id) as { state: ProposalState } | undefined;
      if (row?.state !== 'running') return false;
      const recordedSource = this.db.prepare('SELECT message,chat,revision FROM effect_native_sources WHERE id=?')
        .get(id) as { message: string; chat: string; revision: number } | undefined;
      const effectiveSource: EffectSource | undefined = source ?? recordedSource;
      this.importLegacyPendingConfirmations();
      if (this.settleConfirmed(id, this.getExpectedExecutionRaw(id))) return false;
      this.db.prepare('DELETE FROM effect_expected_executions WHERE id=?').run(id);
      this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(id);
      this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
      this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE id=?').run(id);
      if (effectiveSource && 'message' in effectiveSource && this.delegationRevoked(effectiveSource)) {
        this.db.prepare("UPDATE effects SET state='denied',details=? WHERE id=?")
          .run(JSON.stringify({ reason: this.isRecalled(effectiveSource.message, effectiveSource.chat) ? 'recalled' : 'source_changed' }), id);
        return false;
      }
      this.db.prepare("UPDATE effects SET state='queued',details=NULL WHERE id=?").run(id);
      if (effectiveSource && 'message' in effectiveSource) {
        this.db.prepare(`
          UPDATE native SET state='eligible'
          WHERE message=? AND chat=? AND state='delegated' AND revision=?
        `).run(effectiveSource.message, effectiveSource.chat, effectiveSource.revision);
      }
      return true;
    });
  }

  recordExpectedExecution(
    id: string,
    expected:
      | Record<string, string | number | undefined>
      | { host?: Record<string, string | number | undefined>; self?: Record<string, string | number | undefined> },
  ): void {
    const isScoped = ('host' in expected && (expected.host === undefined || typeof expected.host === 'object'))
      || ('self' in expected && (expected.self === undefined || typeof expected.self === 'object'));
    const nextHost = cleanIdentityFields(
      isScoped
        ? (expected as { host?: Record<string, string | number | undefined> }).host
        : expected as Record<string, string | number | undefined>,
    );
    const nextSelf = isScoped
      ? cleanIdentityFields((expected as { self?: Record<string, string | number | undefined> }).self)
      : undefined;
    if (!nextHost && !nextSelf) return;
    this.transaction(() => {
      const row = this.db.prepare("SELECT state FROM effects WHERE id=? AND state IN ('queued','running','accepted')").get(id);
      if (!row) return;
      const existing = parseExpectedScopes(this.getExpectedExecutionRaw(id));
      const merged: StoredExpectedExecution = {
        ...((nextHost ?? existing.host) ? { host: nextHost ?? existing.host } : {}),
        ...((nextSelf ?? existing.self) ? { self: nextSelf ?? existing.self } : {}),
      };
      this.db.prepare(`
        INSERT INTO effect_expected_executions(id,expected_execution) VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET expected_execution=excluded.expected_execution
      `).run(id, JSON.stringify(merged));
    });
  }

  /** A pending batch is a snapshot. Another consumer may already own the
   * execution and its confirmations by the time this decision is made. */
  denyQueued(id: string, details?: ProposalResult['details']): void {
    this.transaction(() => {
      const result = this.db.prepare("UPDATE effects SET state='denied',details=? WHERE id=? AND state='queued'")
        .run(details ? JSON.stringify(details) : null, id);
      if (!result.changes) return;
      this.db.prepare('DELETE FROM effect_expected_executions WHERE id=?').run(id);
      this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE id=?').run(id);
      this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
    });
  }

  finish(id: string, state: ProposalState, details?: ProposalResult['details']): void {
    this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM effects WHERE id=? AND state='running'").get(id)) return;
      this.importLegacyPendingConfirmations();
      this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(id);
      let expectedRaw = this.getExpectedExecutionRaw(id);
      if (state !== 'accepted' && this.settleConfirmed(id, expectedRaw)) return;
      let merged: Record<string, string> | undefined = details ? { ...details } : undefined;
      if (state === 'accepted') {
        const base = merged ?? {};
        const scopes = parseExpectedScopes(expectedRaw);
        const derivedHost: ExpectedIdentityFields = {};
        if (!scopes.host) {
          if (base.expectedSessionId) derivedHost.sessionId = base.expectedSessionId;
          if (base.expectedWorkerGeneration !== undefined) derivedHost.workerGeneration = base.expectedWorkerGeneration;
          if (base.expectedHostTurnId) derivedHost.turnId = base.expectedHostTurnId;
          if (base.expectedDispatchAttempt !== undefined) derivedHost.dispatchAttempt = base.expectedDispatchAttempt;
          if (base.expectedExecutionKey) derivedHost.executionKey = base.expectedExecutionKey;
        }
        const derivedSelf: ExpectedIdentityFields = {};
        if (!scopes.self && (base.sessionId || base.turnId || base.workerGeneration !== undefined || base.dispatchAttempt !== undefined)) {
          if (base.sessionId) derivedSelf.sessionId = base.sessionId;
          if (base.turnId) derivedSelf.turnId = base.turnId;
          if (base.workerGeneration !== undefined) derivedSelf.workerGeneration = base.workerGeneration;
          if (base.dispatchAttempt !== undefined) derivedSelf.dispatchAttempt = base.dispatchAttempt;
        }
        if (Object.keys(derivedHost).length > 0 || Object.keys(derivedSelf).length > 0) {
          const nextScopes: StoredExpectedExecution = {
            ...((scopes.host ?? (Object.keys(derivedHost).length > 0 ? derivedHost : undefined))
              ? { host: scopes.host ?? derivedHost } : {}),
            ...((scopes.self ?? (Object.keys(derivedSelf).length > 0 ? derivedSelf : undefined))
              ? { self: scopes.self ?? derivedSelf } : {}),
          };
          expectedRaw = JSON.stringify(nextScopes);
          this.db.prepare(`
            INSERT INTO effect_expected_executions(id,expected_execution) VALUES(?,?)
            ON CONFLICT(id) DO UPDATE SET expected_execution=excluded.expected_execution
          `).run(id, expectedRaw);
        }
        const pendingRows = this.db.prepare(
          'SELECT delivery,extra FROM pending_delivery_confirmation_tuples WHERE id=? ORDER BY created ASC, tuple_key ASC',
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
        this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE id=?').run(id);
        this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
      } else {
        this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE id=?').run(id);
        this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE id=?').run(id);
        this.db.prepare('DELETE FROM effect_expected_executions WHERE id=?').run(id);
      }
      this.db.prepare("UPDATE effects SET state=?,details=? WHERE id=? AND state='running'")
        .run(state, merged ? JSON.stringify(merged) : null, id);
    });
  }

  /** A proven pre-write cancellation can race the host's queue ACK. Keep
   * an already confirmed delivery and reject stale worker/attempt evidence. */
  rejectDelivery(id: string, reason: 'recalled' | 'filtered_empty', extra: Record<string, string>): void {
    this.transaction(() => {
      const row = this.db.prepare("SELECT details FROM effects WHERE id=? AND state IN ('running','accepted')")
        .get(id) as { details: string | null } | undefined;
      if (!row) return;
      const details = row.details ? JSON.parse(row.details) as Record<string, string> : {};
      const expected = this.getExpectedExecutionRaw(id);
      if (details.delivery || !this.matchesConfirmationTuple(id, expected, details, 'started', extra)) return;
      this.importLegacyPendingConfirmations();
      const pending = this.db.prepare('SELECT delivery,extra FROM pending_delivery_confirmation_tuples WHERE id=?')
        .all(id) as Array<{ delivery: 'started' | 'appended'; extra: string | null }>;
      if (pending.some(row => this.matchesConfirmationTuple(id, expected, details, row.delivery,
        row.extra ? JSON.parse(row.extra) : undefined))) return;
      this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE id=?').run(id);
      this.db.prepare('DELETE FROM effect_expected_executions WHERE id=?').run(id);
      this.db.prepare("UPDATE effects SET state='denied',details=? WHERE id=?")
        .run(JSON.stringify({ ...details, ...extra, reason }), id);
      this.db.prepare('DELETE FROM effect_native_sources WHERE id=?').run(id);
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
        const scopes = parseExpectedScopes(expectedRaw);
        if ((delivery === 'appended' && scopes.host) || delivery === 'started') {
          if (!this.matchesConfirmationTuple(id, expectedRaw, {}, delivery, extra)) return;
        }
        const tupleKey = confirmationTupleKey(delivery, extra);
        this.db.prepare(`
          INSERT INTO pending_delivery_confirmation_tuples(id,tuple_key,delivery,extra,created) VALUES(?,?,?,?,?)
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
      this.importLegacyPendingConfirmations();
      // Reconcile any running effects that already persisted their expected
      // execution tuple and received a matching native confirmation before crash.
      const runningRows = this.db.prepare(`
        SELECT e.id, x.expected_execution
        FROM effects e
        LEFT JOIN effect_expected_executions x ON x.id = e.id
        WHERE e.state='running'
      `).all() as Array<{ id: string; expected_execution: string | null }>;
      for (const row of runningRows) this.settleConfirmed(row.id, row.expected_execution);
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
    this.db.prepare('DELETE FROM reaction_event_starts WHERE created<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM reaction_starts WHERE created<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM pending_delivery_confirmations WHERE created<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM pending_delivery_confirmation_tuples WHERE created<?').run(now - RETENTION);
  }
}
