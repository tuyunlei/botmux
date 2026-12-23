import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../../../services/sqlite-compat.js';
import type { FeishuMessageLocation } from "./feishu.js";
import { HOST_EXCHANGE_EVENT, type DeliveryGapV1, type EventScope, type EventV1 } from './contract.js';

export const MAX_EVENT_BYTES = 128 * 1024;
/** Seven days, the retention upstream BotMux uses for turn receipts. */
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 2048;
/** Host↔Feishu exchanges are retained in their own pool, so a busy bot's
 * exchanges never push out other plugins' undelivered events. */
const MAX_EXCHANGE_ROWS = 4096;
const POOL_EVENTS = 0;
const POOL_EXCHANGES = 1;
/** Early delivery occupies a row, but its canonical wake row owns retention. */
const POOL_REACTION_OBSERVATIONS = 2;
const poolOf = (event: Pick<EventV1, 'providerType'>) =>
  event.providerType === HOST_EXCHANGE_EVENT ? POOL_EXCHANGES : POOL_EVENTS;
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

/** One plugin's ordered stream of one partition. */
export interface DeliveryLane {
  pluginId: string;
  partition: string;
}

/** Events of a lane a plugin will never receive, recorded at their place. */
export interface PendingGap extends DeliveryLane, DeliveryGapV1 {
  id: number;
  /** The scope of the lost events, without a thread. */
  scope: EventScope;
  created: number;
  attempts: number;
}

/** What a lane delivers next, and from when. */
export type LaneHead =
  | { kind: 'event'; retryAt: number; pending: PendingEvent }
  | { kind: 'gap'; retryAt: number; gap: PendingGap };

type GapRow = {
  id: number; plugin: string; partition: string; reason: DeliveryGapV1['reason']; from_seq: number; to_seq: number;
  lost: number; first_received: number; last_received: number; scope: string; detail: string | null;
  created: number; attempts: number; retry_at: number;
};

/** A lane with something the plugin has not acknowledged (see `laneStatus`). */
export interface LanePending {
  partition: string;
  /** Undelivered or unacknowledged events (a delivery in flight included). */
  events: number;
  /** Gaps the plugin has not taken. */
  gaps: number;
  /** The lowest sequence number still owed in the lane. */
  headSeq: number | null;
  oldestReceivedAt: number | null;
}

export interface LaneStatus {
  /** When the answer was read (ms). */
  at: number;
  /** The journal's newest sequence number at `at`. */
  throughSeq: number;
  pending: LanePending[];
}

export class EventJournal {
  private readonly db: DatabaseSyncLike;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly appendListeners = new Set<(lanes: DeliveryLane[]) => void>();
  /** Lanes that received an event or a gap in the open transaction. */
  private touched: DeliveryLane[] = [];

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
        CREATE TABLE IF NOT EXISTS gaps (
          id INTEGER PRIMARY KEY AUTOINCREMENT, plugin TEXT NOT NULL, partition TEXT NOT NULL,
          reason TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, lost INTEGER NOT NULL,
          first_received INTEGER NOT NULL, last_received INTEGER NOT NULL, scope TEXT NOT NULL, detail TEXT,
          created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, error TEXT
        );
        CREATE INDEX IF NOT EXISTS gap_lane ON gaps(plugin, partition, to_seq);
        CREATE TABLE IF NOT EXISTS cards (
          card TEXT PRIMARY KEY, message TEXT NOT NULL, received INTEGER NOT NULL
        );
      `);
      // Older journals have one pool; their rows are all ordinary events.
      const columns = this.db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
      if (!columns.some(column => column.name === 'pool')) {
        this.db.exec(`ALTER TABLE events ADD COLUMN pool INTEGER NOT NULL DEFAULT ${POOL_EVENTS}`);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS event_pool ON events(pool, seq)');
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

  close(): void {
    this.appendListeners.clear();
    this.db.close();
  }

  /**
   * Called after every commit that gave lanes something new to deliver: an
   * event, or a gap where retention removed undelivered events. The journal has
   * one writer, so this sees every append, whichever process asked for it.
   * Listeners run synchronously and must not throw; a failing one is skipped.
   */
  onAppend(listener: (lanes: DeliveryLane[]) => void): () => void {
    this.appendListeners.add(listener);
    return () => { this.appendListeners.delete(listener); };
  }

  private notify(): void {
    const lanes = this.touched;
    this.touched = [];
    if (!lanes.length) return;
    for (const listener of this.appendListeners) {
      try { listener(lanes); } catch { /* the periodic sweep finds the lanes */ }
    }
  }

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

  /** Which message a CardKit card is, for exchanges that name only the card. */
  rememberCard(card: string, message: string, received: number): void {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO cards VALUES (?, ?, ?) ON CONFLICT(card) DO UPDATE SET message=excluded.message, received=excluded.received
      `).run(card, message, received);
      this.db.prepare('DELETE FROM cards WHERE rowid IN (SELECT rowid FROM cards ORDER BY received DESC, rowid DESC LIMIT -1 OFFSET ?)')
        .run(MAX_SENDERS);
    });
  }

  cardMessage(card: string): string | undefined {
    return (this.db.prepare('SELECT message FROM cards WHERE card=?').get(card) as { message: string } | undefined)?.message;
  }

  confirmedSender(chat: string, message: string): NonNullable<EventV1['correlation']> | undefined {
    const row = this.db.prepare('SELECT correlation FROM senders WHERE chat=? AND message=?')
      .get(chat, message) as { correlation: string } | undefined;
    if (row) return JSON.parse(row.correlation);
  }

  reactionActive(event: EventV1): boolean {
    if (event.scope.kind !== 'chat' || event.actor?.kind !== 'user' || !event.actor.openId) return false;
    const { messageId, emoji, reactionId, target } = event.data as {
      messageId?: string; emoji?: string; reactionId?: string; target?: { rootId?: string };
    };
    if (!messageId || !emoji || !event.occurredAt) return false;
    const current = this.locate(event.source.tenantKey ?? '', messageId);
    const thread = event.scope.threadId;
    // A proposal was judged for the event's original location. A newer known
    // location invalidates it rather than moving that judgment to a new session.
    if (current && (current.chatId !== event.scope.id || current.threadId !== thread
      || (thread && (current.target?.rootId ?? messageId) !== (target?.rootId ?? messageId)))) return false;
    // An identified removal belongs only to that click, even if a new
    // click shares its millisecond. Without both ids, ties fail closed.
    const cancelled = this.db.prepare(`
      SELECT 1 FROM events WHERE json_extract(body,'$.scope.id')=?
        AND json_extract(body,'$.data.messageId')=?
        AND (json_extract(body,'$.kind')='message.recalled' OR
          (json_extract(body,'$.kind')='reaction.deleted' AND json_extract(body,'$.actor.kind')='user'
            AND json_extract(body,'$.actor.openId')=? AND json_extract(body,'$.data.emoji')=?
            AND CASE WHEN ? IS NOT NULL AND json_extract(body,'$.data.reactionId') IS NOT NULL
              THEN json_extract(body,'$.data.reactionId')=?
              ELSE coalesce(json_extract(body,'$.occurredAt'),received)>=? END))
      LIMIT 1
    `).get(event.scope.id, messageId, event.actor.openId, emoji, reactionId ?? null, reactionId ?? null, event.occurredAt);
    if (cancelled) return false;
    const latest = this.db.prepare(`
      SELECT id FROM events WHERE json_extract(body,'$.kind')='reaction.created'
        AND pool != ${POOL_REACTION_OBSERVATIONS}
        AND json_extract(body,'$.scope.id')=? AND json_extract(body,'$.data.messageId')=?
        AND json_extract(body,'$.actor.openId')=? AND json_extract(body,'$.data.emoji')=?
      ORDER BY coalesce(json_extract(body,'$.occurredAt'),received) DESC, seq DESC LIMIT 1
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
      this.touched = [];
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  append(event: Omit<EventV1, 'seq'>, plugins: string[]): number {
    const lost = this.transaction(() => {
      return this.insert(event, plugins) ? this.trimEvents(-1) : 0;
    });
    this.notify();
    return lost;
  }

  /** Observation-only rows expose the provider ID but do not own its wake row. */
  private reactionObservationKey(id: string): string {
    return `observation:${id}`;
  }

  reactionObservation(id: string): Omit<EventV1, 'seq'> | undefined {
    const row = this.db.prepare('SELECT body FROM events WHERE id=?').get(this.reactionObservationKey(id)) as
      { body: string } | undefined;
    return row ? JSON.parse(row.body) : undefined;
  }

  appendReactionObservation(event: Omit<EventV1, 'seq'>, plugins: string[]): number | undefined {
    const lost = this.transaction(() => {
      // A previous arrival may already have reached every observer through
      // the ordinary path, including the lookup-limit fallback.
      if (this.db.prepare('SELECT 1 FROM events WHERE id=?').get(event.id)) return;
      if (this.insert(event, plugins, this.reactionObservationKey(event.id))) return this.trimEvents(-1);
    });
    this.notify();
    return lost;
  }

  pendingReactionRefreshes(): Array<Omit<EventV1, 'seq'>> {
    const rows = this.db.prepare(`
      SELECT body FROM events WHERE pool=${POOL_REACTION_OBSERVATIONS}
        AND json_type(body,'$.reactionRefreshRecipients')='array' ORDER BY seq
    `).all() as Array<{ body: string }>;
    return rows.map(row => JSON.parse(row.body));
  }

  finishReactionRefresh(event: Omit<EventV1, 'seq'>, plugins: string[]): number {
    const lost = this.transaction(() => {
      const resolved = this.db.prepare(`
        UPDATE events SET body=json_remove(body,'$.reactionRefreshRecipients')
        WHERE id=? AND json_type(body,'$.reactionRefreshRecipients')='array'
      `).run(this.reactionObservationKey(event.id));
      return resolved.changes && this.insert(event, plugins) ? this.trimEvents(-1) : 0;
    });
    this.notify();
    return lost;
  }

  appendWebhook(event: Omit<EventV1, 'seq'>, fingerprint: string, plugins: string[]) {
    const result = this.transaction(() => {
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
    this.notify();
    return result;
  }

  private insert(event: Omit<EventV1, 'seq'>, plugins: string[], storageId = event.id): boolean {
    const body = JSON.stringify(event);
    if (Buffer.byteLength(body) > MAX_EVENT_BYTES) throw new Error('event_body_too_large');
    const insert = this.db.prepare(
      'INSERT INTO events(id, partition, received, body, pool) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
    ).run(storageId, event.partition, event.receivedAt, body,
      storageId === event.id ? poolOf(event) : POOL_REACTION_OBSERVATIONS);
    if (!insert.changes) return false;
    const recipient = this.db.prepare('INSERT INTO recipients(seq, plugin, partition) VALUES (?, ?, ?)');
    for (const plugin of plugins) {
      recipient.run(insert.lastInsertRowid, plugin, event.partition);
      this.touched.push({ pluginId: plugin, partition: event.partition });
    }
    return true;
  }

  private get pending(): string {
    return `
    r.seq > coalesce(c.seq, 0)
      AND r.attempts < ${this.maxAttempts}
  `;
  }

  /**
   * Remove events past retention. Undelivered ones become a gap in each lane
   * that lost them, at the place of the last lost event; returns how many
   * undelivered (plugin, event) pairs were lost.
   */
  private trimEvents(expireBefore: number): number {
    const cutoffOf = (pool: number, rows: number) => (this.db.prepare(
      'SELECT seq FROM events WHERE pool=? ORDER BY seq DESC LIMIT 1 OFFSET ?',
    ).get(pool, rows) as { seq: number } | undefined)?.seq;
    const cutoff = cutoffOf(POOL_EVENTS, MAX_ROWS);
    const exchangeCutoff = cutoffOf(POOL_EXCHANGES, MAX_EXCHANGE_ROWS);
    if (cutoff === undefined && exchangeCutoff === undefined && expireBefore < 0) return 0;
    // Do not count a split reaction twice. Pending observations survive
    // short bursts; completed ones expire with their canonical event.
    const expired = `e.received <= ?1 OR (e.pool=${POOL_EVENTS} AND e.seq <= ?2)
      OR (e.pool=${POOL_EXCHANGES} AND e.seq <= ?3)
      OR (e.pool=${POOL_REACTION_OBSERVATIONS}
        AND json_type(e.body,'$.reactionRefreshRecipients') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM events canonical WHERE canonical.id=json_extract(e.body,'$.id') AND canonical.seq > ?2
        ))`;
    const args = [expireBefore, cutoff ?? 0, exchangeCutoff ?? 0];
    const rows = this.db.prepare(`
      SELECT r.plugin, r.partition, e.seq, e.received, json_extract(e.body, '$.scope') AS scope
      FROM events e JOIN recipients r ON r.seq=e.seq
      LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      WHERE (${expired}) AND ${this.pending}
      ORDER BY r.plugin, r.partition, e.seq
    `).all(...args) as Array<{ plugin: string; partition: string; seq: number; received: number; scope: string }>;
    this.db.prepare(`DELETE FROM events AS e WHERE ${expired}`).run(...args);
    // One gap per run of lost events with nothing the plugin still receives in
    // between: a surviving event (the pools are trimmed separately) or gap
    // keeps its place, before the loss that came after it.
    const lanes = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = JSON.stringify([row.plugin, row.partition]);
      lanes.set(key, [...(lanes.get(key) ?? []), row]);
    }
    for (const lane of lanes.values()) {
      const { plugin, partition } = lane[0]!;
      const surviving = new Set((this.db.prepare(`
        SELECT r.seq AS seq FROM recipients r LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
        WHERE r.plugin=?1 AND r.partition=?2 AND ${this.pending} AND r.seq BETWEEN ?3 AND ?4
        UNION SELECT to_seq AS seq FROM gaps WHERE plugin=?1 AND partition=?2 AND to_seq BETWEEN ?3 AND ?4
      `).all(plugin, partition, lane[0]!.seq, lane.at(-1)!.seq) as Array<{ seq: number }>).map(row => row.seq));
      const sorted = [...surviving].sort((a, b) => a - b);
      let run: typeof rows = [];
      const flush = () => {
        if (!run.length) return;
        this.recordRetentionGap({
          plugin, partition, lost: run.length, fromSeq: run[0]!.seq, toSeq: run.at(-1)!.seq,
          firstReceived: Math.min(...run.map(row => row.received)), lastReceived: Math.max(...run.map(row => row.received)),
          scope: run.at(-1)!.scope,
        });
        run = [];
      };
      for (const row of lane) {
        if (run.length && sorted.some(seq => seq > run.at(-1)!.seq && seq < row.seq)) flush();
        run.push(row);
      }
      flush();
    }
    return rows.length;
  }

  private recordRetentionGap(lane: { plugin: string; partition: string; lost: number; fromSeq: number; toSeq: number;
    firstReceived: number; lastReceived: number; scope: string }): void {
    // Extend the lane's newest undelivered retention gap when nothing the
    // plugin still receives lies between it and the newly lost events.
    const previous = this.db.prepare(`
      SELECT id, to_seq FROM gaps WHERE plugin=? AND partition=? AND reason='retention' AND attempts < ${this.maxAttempts}
      ORDER BY to_seq DESC LIMIT 1
    `).get(lane.plugin, lane.partition) as { id: number; to_seq: number } | undefined;
    // Anything the plugin still receives in between, an event or another gap
    // (a quarantine), keeps the two losses apart.
    const between = previous && this.db.prepare(`
      SELECT 1 FROM recipients r LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      WHERE r.plugin=?1 AND r.partition=?2 AND ${this.pending} AND r.seq > ?3 AND r.seq < ?4
      UNION SELECT 1 FROM gaps WHERE plugin=?1 AND partition=?2 AND id<>?5 AND to_seq > ?3 AND to_seq < ?4 LIMIT 1
    `).get(lane.plugin, lane.partition, previous.to_seq, lane.fromSeq, previous.id);
    if (previous && !between && previous.to_seq < lane.fromSeq) {
      this.db.prepare(`
        UPDATE gaps SET to_seq=?, lost=lost+?, first_received=min(first_received, ?),
          last_received=max(last_received, ?) WHERE id=?
      `).run(lane.toSeq, lane.lost, lane.firstReceived, lane.lastReceived, previous.id);
    } else {
      this.insertGap(lane.plugin, lane.partition, 'retention', lane.fromSeq, lane.toSeq, lane.lost,
        lane.firstReceived, lane.lastReceived, lane.scope, undefined);
    }
    this.touched.push({ pluginId: lane.plugin, partition: lane.partition });
  }

  private insertGap(plugin: string, partition: string, reason: DeliveryGapV1['reason'], fromSeq: number, toSeq: number,
    lost: number, firstReceived: number, lastReceived: number, scope: string, detail: unknown): void {
    let parsed: EventScope = { kind: 'unresolved' };
    try { parsed = JSON.parse(scope) as EventScope; } catch { /* keep unresolved */ }
    const laneScope: EventScope = parsed.kind === 'chat' ? { kind: 'chat', id: parsed.id } : parsed;
    this.db.prepare(`
      INSERT INTO gaps(plugin, partition, reason, from_seq, to_seq, lost, first_received, last_received, scope, detail, created)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(plugin, partition, reason, fromSeq, toSeq, lost, firstReceived, lastReceived,
      JSON.stringify(laneScope), detail === undefined ? null : JSON.stringify(detail), Date.now());
  }

  prune(now: number): number {
    const lost = this.transaction(() => {
      const gap = this.trimEvents(now - MAX_AGE);
      this.db.prepare('DELETE FROM webhook_ingress WHERE received <= ?').run(now - MAX_AGE);
      this.db.prepare('DELETE FROM locations WHERE received <= ?').run(now - MAX_AGE);
      this.db.prepare('DELETE FROM senders WHERE received <= ?').run(now - SENDER_MAX_AGE);
      this.db.prepare('DELETE FROM cards WHERE received <= ?').run(now - SENDER_MAX_AGE);
      this.db.exec(`
        DELETE FROM cursors AS c WHERE NOT EXISTS (
          SELECT 1 FROM recipients r WHERE r.plugin=c.plugin AND r.partition=c.partition
        )
      `);
      return gap;
    });
    this.notify();
    return lost;
  }

  /**
   * The lane's next item: its oldest undelivered event or gap, whichever comes
   * first, even when it is not due yet (`retryAt`), so nothing overtakes it.
   */
  head(lane: DeliveryLane): LaneHead | undefined {
    const event = this.db.prepare(`
      SELECT e.body, e.seq, r.attempts, r.retry_at FROM recipients r JOIN events e ON e.seq=r.seq
      LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      WHERE r.plugin=? AND r.partition=? AND ${this.pending}
      ORDER BY r.seq LIMIT 1
    `).get(lane.pluginId, lane.partition) as { body: string; seq: number; attempts: number; retry_at: number } | undefined;
    const gap = this.db.prepare(`
      SELECT * FROM gaps WHERE plugin=? AND partition=? AND attempts < ${this.maxAttempts} ORDER BY to_seq LIMIT 1
    `).get(lane.pluginId, lane.partition) as GapRow | undefined;
    if (gap && (!event || gap.to_seq < event.seq)) return { kind: 'gap', retryAt: gap.retry_at, gap: toGap(gap) };
    if (!event) return;
    return { kind: 'event', retryAt: event.retry_at, pending: {
      pluginId: lane.pluginId, attempts: event.attempts, event: { ...JSON.parse(event.body), seq: event.seq },
    } };
  }

  /** Lanes with anything undelivered, optionally of one plugin. */
  pendingLanes(pluginId?: string, limit = 4096): DeliveryLane[] {
    const rows = this.db.prepare(`
      SELECT plugin, partition FROM (
        SELECT r.plugin, r.partition FROM recipients r
        LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
        WHERE ${this.pending} AND (?1 IS NULL OR r.plugin=?1)
        UNION SELECT plugin, partition FROM gaps WHERE attempts < ${this.maxAttempts} AND (?1 IS NULL OR plugin=?1)
      ) LIMIT ?2
    `).all(pluginId ?? null, limit) as Array<{ plugin: string; partition: string }>;
    return rows.map(row => ({ pluginId: row.plugin, partition: row.partition }));
  }

  advance({ pluginId, event }: PendingEvent): void {
    // Retention can delete the row while a service is processing it.
    this.db.prepare(`
      INSERT INTO cursors(plugin, partition, seq)
        SELECT plugin, partition, seq FROM recipients WHERE seq=? AND plugin=?
      ON CONFLICT(plugin, partition) DO UPDATE SET seq=max(seq, excluded.seq)
    `).run(event.seq, pluginId);
  }

  /**
   * Count a rejected delivery. Returns when to try again, or `quarantined`
   * after the last attempt; a quarantined event leaves a gap in its place.
   */
  fail({ pluginId, event, attempts }: PendingEvent, now: number, code: string): { retryAt: number } | 'quarantined' | 'stale' {
    const next = attempts + 1;
    const retryAt = now + this.retryBaseMs * 2 ** attempts;
    const result = this.transaction(() => {
      const failed = this.db.prepare(`
        UPDATE recipients SET attempts=?, retry_at=?, error=? WHERE seq=? AND plugin=? AND attempts=?
      `).run(next, retryAt, code, event.seq, pluginId, attempts);
      if (!failed.changes) return 'stale' as const;
      if (next < this.maxAttempts) return { retryAt };
      this.insertGap(pluginId, event.partition, 'quarantine', event.seq, event.seq, 1, event.receivedAt, event.receivedAt,
        JSON.stringify(event.scope), { eventId: event.id, error: code });
      this.touched.push({ pluginId, partition: event.partition });
      return 'quarantined' as const;
    });
    this.notify();
    return result;
  }

  /** Hold a lane head until `retryAt` without counting a delivery attempt. */
  defer({ pluginId, event, attempts }: PendingEvent, retryAt: number, code: string): void {
    this.db.prepare(`
      UPDATE recipients SET retry_at=?, error=? WHERE seq=? AND plugin=? AND attempts=?
    `).run(retryAt, code, event.seq, pluginId, attempts);
  }

  /** The plugin acknowledged the gap, or does not receive gaps. A gap that
   * grew meanwhile stays and is delivered again with its new extent. */
  settleGap(gap: PendingGap): void {
    this.db.prepare('DELETE FROM gaps WHERE id=? AND to_seq=? AND lost=?').run(gap.id, gap.toSeq, gap.lost);
  }

  /**
   * Count a rejected gap delivery. A gap is never dropped: after the last
   * counted attempt it stays at the head of its lane and is retried at the
   * longest interval (`undeliverable`), so nothing after it is delivered
   * until the plugin takes it. `stale`: the gap grew meanwhile; deliver again.
   */
  failGap(gap: PendingGap, now: number, code: string): { retryAt: number; undeliverable?: true } | 'stale' {
    const next = Math.min(gap.attempts + 1, this.maxAttempts - 1);
    const undeliverable = gap.attempts + 1 >= this.maxAttempts;
    const retryAt = now + this.retryBaseMs * 2 ** Math.min(gap.attempts, this.maxAttempts - 1);
    const changed = this.db.prepare('UPDATE gaps SET attempts=?, retry_at=?, error=? WHERE id=? AND attempts=? AND to_seq=? AND lost=?')
      .run(next, retryAt, code, gap.id, gap.attempts, gap.toSeq, gap.lost);
    if (!changed.changes) return 'stale';
    return undeliverable ? { retryAt, undeliverable: true } : { retryAt };
  }

  /** Hold a gap at the lane head until `retryAt` without counting an attempt. */
  deferGap(gap: PendingGap, retryAt: number, code: string): void {
    this.db.prepare('UPDATE gaps SET retry_at=?, error=? WHERE id=? AND attempts=? AND to_seq=? AND lost=?')
      .run(retryAt, code, gap.id, gap.attempts, gap.toSeq, gap.lost);
  }

  /**
   * What this plugin still has to take, lane by lane, and the moment that
   * answer holds for. Read in one journal transaction (which also excludes
   * appends), so: every event the journal held for this plugin at `at` (that
   * is, with `seq <= throughSeq`) on a lane not listed in `pending` has been
   * delivered and acknowledged, or replaced by a gap the plugin acknowledged.
   * A delivery in flight is not acknowledged yet: its lane is listed. A gap
   * the plugin has not taken lists its lane too.
   */
  laneStatus(pluginId: string, now: () => number = Date.now): LaneStatus {
    return this.transaction(() => {
      const at = now();
      // The tail can have been trimmed. The allocation frontier is monotonic.
      const throughSeq = (this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='events'")
        .get() as { seq: number } | undefined)?.seq ?? 0;
      const lanes = new Map<string, LanePending>();
      const lane = (partition: string) => {
        let value = lanes.get(partition);
        if (!value) lanes.set(partition, value = { partition, events: 0, gaps: 0, headSeq: null, oldestReceivedAt: null });
        return value;
      };
      const events = this.db.prepare(`
        SELECT r.partition AS partition, count(*) AS events, min(r.seq) AS headSeq, min(e.received) AS oldest
        FROM recipients r JOIN events e ON e.seq=r.seq
        LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
        WHERE r.plugin=? AND ${this.pending}
        GROUP BY r.partition
      `).all(pluginId) as Array<{ partition: string; events: number; headSeq: number; oldest: number }>;
      for (const row of events) {
        Object.assign(lane(row.partition), { events: row.events, headSeq: row.headSeq, oldestReceivedAt: row.oldest });
      }
      const gaps = this.db.prepare(`
        SELECT partition, count(*) AS gaps, min(from_seq) AS fromSeq, min(first_received) AS oldest
        FROM gaps WHERE plugin=? GROUP BY partition
      `).all(pluginId) as Array<{ partition: string; gaps: number; fromSeq: number; oldest: number }>;
      for (const row of gaps) {
        const value = lane(row.partition);
        value.gaps = row.gaps;
        value.headSeq = value.headSeq === null ? row.fromSeq : Math.min(value.headSeq, row.fromSeq);
        value.oldestReceivedAt = value.oldestReceivedAt === null ? row.oldest : Math.min(value.oldestReceivedAt, row.oldest);
      }
      return { at, throughSeq, pending: [...lanes.values()].sort((a, b) => (a.headSeq ?? 0) - (b.headSeq ?? 0)) };
    });
  }

  /** The newest sequence number in the journal (0 when empty). */
  maxSeq(): number {
    return (this.db.prepare('SELECT max(seq) AS seq FROM events').get() as { seq: number | null }).seq ?? 0;
  }

  /** Whether the plugin still has events up to `seq` it has not acknowledged. */
  pendingThrough(pluginId: string, seq: number): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM recipients r LEFT JOIN cursors c ON c.plugin=r.plugin AND c.partition=r.partition
      WHERE r.plugin=? AND r.seq <= ? AND ${this.pending} LIMIT 1
    `).get(pluginId, seq);
  }

  /** Whether the plugin has a gap it has not taken, in these lanes or any. */
  gapsPending(pluginId: string, partitions?: readonly string[]): boolean {
    if (partitions && !partitions.length) return false;
    const filter = partitions ? `AND partition IN (${partitions.map(() => '?').join(',')})` : '';
    return !!this.db.prepare(`SELECT 1 FROM gaps WHERE plugin=? ${filter} LIMIT 1`).get(pluginId, ...(partitions ?? []));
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

function toGap(row: GapRow): PendingGap {
  const detail = row.detail ? JSON.parse(row.detail) as { eventId?: string; error?: string } : {};
  return {
    id: row.id, pluginId: row.plugin, partition: row.partition, reason: row.reason, lost: row.lost,
    fromSeq: row.from_seq, toSeq: row.to_seq, firstReceivedAt: row.first_received, lastReceivedAt: row.last_received,
    scope: JSON.parse(row.scope) as EventScope, created: row.created, attempts: row.attempts,
    ...(detail.eventId ? { eventId: detail.eventId } : {}), ...(detail.error ? { error: detail.error } : {}),
  };
}
