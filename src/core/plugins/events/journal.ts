import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../../../services/sqlite-compat.js';
import type { FeishuMessageLocation } from "./feishu.js";
import type { EventV1 } from './contract.js';

export const MAX_EVENT_BYTES = 128 * 1024;
/** Seven days, the retention upstream BotMux uses for turn receipts. */
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 2048;
const MAX_WEBHOOK_KEYS = 4096;
/** Reaction wake resolves the session that sent a message from this index.
 * It keeps its own retention, independent of the event ring buffer above. */
const SENDER_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_SENDERS = 65_536;
/** The owning daemon is the only writer; the timeout covers a reader or a
 * process left over from an older build. 5 s is what most BotMux stores use. */
const BUSY_TIMEOUT_MS = 5000;

export interface PendingEvent {
  pluginId: string;
  attempts: number;
  event: EventV1;
}

export class EventJournal {
  private readonly db: DatabaseSyncLike;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;

  /** `retry`: see PluginEventPolicy (`maxAttempts`, `retryBaseMs`). */
  constructor(path: string, retry: { maxAttempts: number; retryBaseMs: number } = { maxAttempts: 5, retryBaseMs: 1000 }) {
    this.maxAttempts = retry.maxAttempts;
    this.retryBaseMs = retry.retryBaseMs;
    this.db = openDatabaseSyncOrThrow(path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      const sendersExisted = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='senders'").get();
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
          partition TEXT NOT NULL, received INTEGER NOT NULL, body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS recipients (
          seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
          plugin TEXT NOT NULL, partition TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
          retry_at INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY (seq, plugin)
        );
        CREATE INDEX IF NOT EXISTS recipient_lane ON recipients(plugin, partition, seq);
        CREATE TABLE IF NOT EXISTS cursors (
          plugin TEXT NOT NULL, partition TEXT NOT NULL, seq INTEGER NOT NULL,
          PRIMARY KEY (plugin, partition)
        );
        CREATE TABLE IF NOT EXISTS locations (
          tenant TEXT NOT NULL, message TEXT NOT NULL, chat TEXT NOT NULL,
          thread TEXT, received INTEGER NOT NULL, PRIMARY KEY (tenant, message)
        );
        CREATE TABLE IF NOT EXISTS location_targets (
          tenant TEXT NOT NULL, message TEXT NOT NULL, target TEXT NOT NULL,
          PRIMARY KEY (tenant, message),
          FOREIGN KEY (tenant, message) REFERENCES locations(tenant, message) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS webhook_ingress (
          id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, received INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS webhook_ingress_received ON webhook_ingress(received);
        CREATE TABLE IF NOT EXISTS senders (
          chat TEXT NOT NULL, message TEXT NOT NULL, correlation TEXT NOT NULL, received INTEGER NOT NULL,
          PRIMARY KEY (chat, message)
        );
        CREATE INDEX IF NOT EXISTS senders_received ON senders(received);
      `);
      // Journals written before the index existed kept senders as delivery
      // receipts in the event ring buffer; carry the retained ones over once.
      if (!sendersExisted) this.db.exec(`
        INSERT OR IGNORE INTO senders(chat, message, correlation, received)
        SELECT json_extract(body,'$.scope.id'), json_extract(body,'$.subject.id'),
          json_extract(body,'$.correlation'), received FROM events
        WHERE json_extract(body,'$.kind')='delivery.confirmed' AND json_extract(body,'$.source.kind')='host'
          AND json_extract(body,'$.data.operation')='send' AND json_extract(body,'$.scope.kind')='chat'
          AND json_extract(body,'$.subject.id') IS NOT NULL
          AND json_extract(body,'$.correlation.sessionId') IS NOT NULL
        ORDER BY seq DESC
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  /** Record the session whose confirmed send produced `message` in `chat`. */
  rememberSender(chat: string, message: string, correlation: NonNullable<EventV1['correlation']>, received: number): void {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO senders VALUES (?, ?, ?, ?)
        ON CONFLICT(chat, message) DO UPDATE SET correlation=excluded.correlation, received=excluded.received
      `).run(chat, message, JSON.stringify(correlation), received);
      this.db.prepare('DELETE FROM senders WHERE rowid IN (SELECT rowid FROM senders ORDER BY received DESC, rowid DESC LIMIT -1 OFFSET ?)')
        .run(MAX_SENDERS);
    });
  }

  confirmedSender(chat: string, message: string): NonNullable<EventV1['correlation']> | undefined {
    const row = this.db.prepare('SELECT correlation FROM senders WHERE chat=? AND message=?')
      .get(chat, message) as { correlation: string } | undefined;
    if (row) return JSON.parse(row.correlation);
  }

  reactionActive(event: EventV1): boolean {
    if (event.scope.kind !== 'chat' || event.actor?.kind !== 'user' || !event.actor.openId) return false;
    const { messageId, emoji } = event.data as { messageId?: string; emoji?: string };
    if (!messageId || !emoji || !event.occurredAt) return false;
    const cancelled = this.db.prepare(`
      SELECT 1 FROM events WHERE json_extract(body,'$.scope.id')=?
        AND json_extract(body,'$.data.messageId')=?
        AND (json_extract(body,'$.kind')='message.recalled' OR
          (json_extract(body,'$.kind')='reaction.deleted' AND json_extract(body,'$.actor.kind')='user'
            AND coalesce(json_extract(body,'$.occurredAt'),received)>=?))
      LIMIT 1
    `).get(event.scope.id, messageId, event.occurredAt);
    if (cancelled) return false;
    const latest = this.db.prepare(`
      SELECT id FROM events WHERE json_extract(body,'$.kind') IN ('reaction.created','reaction.deleted')
        AND json_extract(body,'$.scope.id')=? AND json_extract(body,'$.data.messageId')=?
        AND json_extract(body,'$.actor.openId')=? AND json_extract(body,'$.data.emoji')=?
      ORDER BY coalesce(json_extract(body,'$.occurredAt'),received) DESC,
        (json_extract(body,'$.kind')='reaction.deleted') DESC, seq DESC LIMIT 1
    `).get(event.scope.id, messageId, event.actor.openId, emoji) as { id: string } | undefined;
    return latest?.id === event.id;
  }

  locate(tenant: string, message: string): FeishuMessageLocation | undefined {
    const row = this.db.prepare(`
      SELECT l.chat AS chatId, l.thread AS threadId, t.target FROM locations l
      LEFT JOIN location_targets t USING (tenant, message)
      WHERE l.message=? AND l.tenant IN (?, '')
      ORDER BY l.tenant=? DESC LIMIT 1
    `).get(message, tenant, tenant) as { chatId: string; threadId: string | null; target: string | null } | undefined;
    if (!row) return;
    return { chatId: row.chatId, threadId: row.threadId ?? undefined,
      target: row.target === null ? undefined : JSON.parse(row.target) };
  }

  index(event: Omit<EventV1, 'seq'>): void {
    if (event.scope.kind !== 'chat' || event.subject?.kind !== 'message') return;
    const { rootId, chatType } = event.data as { rootId?: string; chatType?: string };
    this.rememberLocation(event.source.tenantKey ?? '', event.subject.id, {
      chatId: event.scope.id, threadId: event.scope.threadId,
      target: event.source.kind === 'feishu' ? { rootId, chatType, author: event.actor } : undefined,
    }, event.receivedAt);
  }

  rememberLocation(tenant: string, message: string, location: FeishuMessageLocation, receivedAt: number): void {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO locations VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(tenant, message) DO UPDATE SET
          chat=excluded.chat, thread=coalesce(excluded.thread,locations.thread), received=excluded.received
      `).run(tenant, message, location.chatId, location.threadId ?? null, receivedAt);
      if (location.target) {
        this.db.prepare(`
          INSERT INTO location_targets VALUES (?, ?, ?)
          ON CONFLICT(tenant, message) DO UPDATE SET target=excluded.target
        `).run(tenant, message, JSON.stringify(location.target));
      }
      this.db.prepare('DELETE FROM locations WHERE rowid IN (SELECT rowid FROM locations ORDER BY received DESC, rowid DESC LIMIT -1 OFFSET ?)')
        .run(MAX_ROWS);
    });
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  append(event: Omit<EventV1, 'seq'>, plugins: string[]): number {
    return this.transaction(() => {
      return this.insert(event, plugins) ? this.trimEvents(-1) : 0;
    });
  }

  appendWebhook(event: Omit<EventV1, 'seq'>, fingerprint: string, plugins: string[]) {
    return this.transaction(() => {
      const expireBefore = event.receivedAt - MAX_AGE;
      const lost = this.trimEvents(expireBefore);
      this.db.prepare('DELETE FROM webhook_ingress WHERE received <= ?').run(expireBefore);
      const prior = this.db.prepare('SELECT fingerprint FROM webhook_ingress WHERE id=?')
        .get(event.id) as { fingerprint: string } | undefined;
      if (prior) return { conflict: prior.fingerprint !== fingerprint, lost };
      if (!this.insert(event, plugins)) throw new Error('event_id_still_retained');
      this.db.prepare('INSERT INTO webhook_ingress VALUES (?, ?, ?)').run(event.id, fingerprint, event.receivedAt);
      this.db.prepare(`
        DELETE FROM webhook_ingress WHERE rowid IN (
          SELECT rowid FROM webhook_ingress ORDER BY received DESC, rowid DESC LIMIT -1 OFFSET ?
        )
      `).run(MAX_WEBHOOK_KEYS);
      return { conflict: false, lost: lost + this.trimEvents(-1) };
    });
  }

  private insert(event: Omit<EventV1, 'seq'>, plugins: string[]): boolean {
    const body = JSON.stringify(event);
    if (Buffer.byteLength(body) > MAX_EVENT_BYTES) throw new Error('event_body_too_large');
    const insert = this.db.prepare(
      'INSERT INTO events(id, partition, received, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
    ).run(event.id, event.partition, event.receivedAt, body);
    if (!insert.changes) return false;
    const recipient = this.db.prepare('INSERT INTO recipients(seq, plugin, partition) VALUES (?, ?, ?)');
    for (const plugin of plugins) recipient.run(insert.lastInsertRowid, plugin, event.partition);
    return true;
  }

  private get pending(): string {
    return `
    r.seq > coalesce(c.seq, 0)
      AND r.attempts < ${this.maxAttempts}
  `;
  }

  private trimEvents(expireBefore: number): number {
    const cutoff = this.db.prepare('SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?')
      .get(MAX_ROWS) as { seq: number } | undefined;
    if (!cutoff && expireBefore < 0) return 0;
    const expired = 'e.received <= ? OR e.seq <= ?';
    const args = [expireBefore, cutoff?.seq ?? 0];
    const gap = this.db.prepare(`
      SELECT count(*) AS count FROM events e JOIN recipients r ON r.seq=e.seq
      LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      WHERE (${expired}) AND ${this.pending}
    `).get(...args) as { count: number };
    this.db.prepare(`DELETE FROM events AS e WHERE ${expired}`).run(...args);
    return gap.count;
  }

  prune(now: number): number {
    return this.transaction(() => {
      const gap = this.trimEvents(now - MAX_AGE);
      this.db.prepare('DELETE FROM webhook_ingress WHERE received <= ?').run(now - MAX_AGE);
      this.db.prepare('DELETE FROM locations WHERE received <= ?').run(now - MAX_AGE);
      this.db.prepare('DELETE FROM senders WHERE received <= ?').run(now - SENDER_MAX_AGE);
      this.db.exec(`
        DELETE FROM cursors AS c WHERE NOT EXISTS (
          SELECT 1 FROM recipients r WHERE r.plugin=c.plugin AND r.partition=c.partition
        )
      `);
      return gap;
    });
  }

  heads(now: number, limit: number): PendingEvent[] {
    const rows = this.db.prepare(`
      SELECT e.body, e.seq, r.plugin, r.attempts FROM recipients r JOIN events e ON e.seq=r.seq
      LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      WHERE ${this.pending} AND r.retry_at<=? AND NOT EXISTS (
        SELECT 1 FROM recipients p WHERE p.plugin=r.plugin AND p.partition=r.partition
          AND p.seq < r.seq AND p.seq > coalesce(c.seq, 0) AND p.attempts < ${this.maxAttempts}
      )
      ORDER BY r.seq, r.plugin LIMIT ?
    `).all(now, limit) as Array<{ body: string; seq: number; plugin: string; attempts: number }>;
    return rows.map(row => ({
      pluginId: row.plugin, attempts: row.attempts, event: { ...JSON.parse(row.body), seq: row.seq },
    }));
  }

  advance({ pluginId, event }: PendingEvent): void {
    // Retention can delete the row while a service is processing it.
    this.db.prepare(`
      INSERT INTO cursors(plugin, partition, seq)
        SELECT plugin, partition, seq FROM recipients WHERE seq=? AND plugin=?
      ON CONFLICT(plugin, partition) DO UPDATE SET seq=max(seq, excluded.seq)
    `).run(event.seq, pluginId);
  }

  fail({ pluginId, event, attempts }: PendingEvent, now: number, code: string): boolean {
    const next = attempts + 1;
    const failed = this.db.prepare(`
      UPDATE recipients SET attempts=?, retry_at=?, error=? WHERE seq=? AND plugin=? AND attempts=?
    `).run(next, now + this.retryBaseMs * 2 ** attempts, code, event.seq, pluginId, attempts);
    return !!failed.changes && next === this.maxAttempts;
  }

  /** Hold a lane head until `retryAt` without counting a delivery attempt. */
  defer({ pluginId, event, attempts }: PendingEvent, retryAt: number, code: string): void {
    this.db.prepare(`
      UPDATE recipients SET retry_at=?, error=? WHERE seq=? AND plugin=? AND attempts=?
    `).run(retryAt, code, event.seq, pluginId, attempts);
  }

  status(): Array<{ pluginId: string; lag: number; oldest: number; quarantined: number }> {
    return this.db.prepare(`
      SELECT r.plugin AS pluginId,
        sum(CASE WHEN ${this.pending} THEN 1 ELSE 0 END) AS lag,
        min(CASE WHEN ${this.pending} THEN e.received END) AS oldest,
        sum(CASE WHEN r.attempts>=${this.maxAttempts} THEN 1 ELSE 0 END) AS quarantined
      FROM recipients r JOIN events e ON e.seq=r.seq
      LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      GROUP BY r.plugin
    `).all() as ReturnType<EventJournal['status']>;
  }
}
