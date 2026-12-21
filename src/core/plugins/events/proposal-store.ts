import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow } from '../../../services/sqlite-compat.js';
import type { EventV1, NativeDeclineReason, NativeOutcomeV1 } from './contract.js';
import type { ProposalResult, ProposalState, Submission } from './proposal-contract.js';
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
        CREATE TABLE IF NOT EXISTS native (
          message TEXT PRIMARY KEY, chat TEXT NOT NULL, state TEXT NOT NULL,
          revision INTEGER NOT NULL, modified INTEGER NOT NULL, providerAt INTEGER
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
        CREATE TABLE IF NOT EXISTS reaction_starts (
          chat TEXT NOT NULL, message TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(chat,message)
        );
        DROP TABLE IF EXISTS attachments;
        DROP TABLE IF EXISTS attachment_snapshots;
      `);
      const columns = new Set((this.db.prepare('PRAGMA table_info(native)').all() as Array<{ name: string }>).map(row => row.name));
      if (!columns.has('reason')) this.db.exec('ALTER TABLE native ADD COLUMN reason TEXT');
      if (!columns.has('talk')) this.db.exec('ALTER TABLE native ADD COLUMN talk TEXT');
    } catch (error) {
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
    this.db.prepare(`
      INSERT INTO native(message,chat,state,revision,modified,providerAt) VALUES (?,?,'recalled',0,?,NULL)
      ON CONFLICT(message) DO UPDATE SET state='recalled',revision=native.revision+1,modified=excluded.modified
      WHERE native.chat=excluded.chat AND native.state NOT IN ('claimed','delegated')
    `).run(message, chat, now);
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
      this.db.prepare("INSERT INTO effects VALUES(?,?,?,?,'queued',NULL,?)").run(id, plugin, body, permit.body, now);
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

  beginEffect(id: string, source?: { message: string; chat: string; revision: number } | { reactionMessage: string; chat: string }): boolean {
    return this.transaction(() => {
      const state = this.db.prepare('SELECT state,created FROM effects WHERE id=?').get(id) as { state: ProposalState; created: number } | undefined;
      if (state?.state !== 'queued') return false;
      if (source && 'reactionMessage' in source && !this.db.prepare(
        'INSERT OR IGNORE INTO reaction_starts VALUES (?,?,?)',
      ).run(source.chat, source.reactionMessage, state.created).changes) return false;
      if (source && 'message' in source && !this.db.prepare(`
        UPDATE native SET state='delegated'
        WHERE message=? AND chat=? AND state='eligible' AND revision=?
      `).run(source.message, source.chat, source.revision).changes) return false;
      this.db.prepare("UPDATE effects SET state='running' WHERE id=?").run(id);
      return true;
    });
  }

  finish(id: string, state: ProposalState, details?: ProposalResult['details']): void {
    this.db.prepare("UPDATE effects SET state=?,details=? WHERE id=? AND state IN ('queued','running')")
      .run(state, details ? JSON.stringify(details) : null, id);
  }

  /** Record a native delivery receipt (`appended`/`started`) once the worker
   *  confirms consumption, without overwriting earlier receipt metadata. */
  confirmDelivery(id: string, delivery: 'appended' | 'started', extra?: Record<string, string>): void {
    this.transaction(() => {
      const row = this.db.prepare("SELECT details FROM effects WHERE id=? AND state='accepted'").get(id) as { details: string | null } | undefined;
      if (!row) return;
      const existing = row.details ? JSON.parse(row.details) as Record<string, string> : {};
      const next = { ...existing, ...(extra ?? {}), delivery };
      this.db.prepare("UPDATE effects SET details=? WHERE id=? AND state='accepted'")
        .run(JSON.stringify(next), id);
    });
  }

  recover(): void {
    // An external write may have succeeded before a receipt was committed.
    // A queued command never crossed that boundary and is safe to run.
    this.db.exec("UPDATE effects SET state='unknown' WHERE state='running'");
    this.db.exec("UPDATE native SET state='prohibited',reason='host_restart' WHERE state='pending'");
  }

  prune(now: number): void {
    this.db.prepare('DELETE FROM permits WHERE expires<=?').run(now);
    this.db.prepare("DELETE FROM effects WHERE created<? AND state NOT IN ('queued','running')").run(now - RETENTION);
    this.db.prepare('DELETE FROM native WHERE modified<?').run(now - RETENTION);
    this.db.prepare('DELETE FROM reaction_starts WHERE created<?').run(now - RETENTION);
  }
}
