import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import type { TriggerRequest } from './trigger-types.js';

export interface RecallRoute {
  chatId: string;
  topicId?: string;
  revision: number;
}

export function recallRoute(chatId: string, scope?: string, root?: string, revision = 1): RecallRoute {
  return { chatId, ...(scope === 'thread' ? { topicId: root } : {}), revision };
}

function routeKey(route: RecallRoute): string {
  return JSON.stringify([route.chatId, route.topicId ?? null, route.revision]);
}

export function matchesRecallRoute(a: RecallRoute, b: RecallRoute): boolean {
  return routeKey(a) === routeKey(b);
}

export const isRecallTurnId = (id?: string): id is string => /^lark-recall-[a-f0-9]{64}$/.test(id ?? '');

export interface RecallInput {
  chatId: string;
  messageId: string;
  sessionId: string;
  turnId: string;
  route?: RecallRoute;
  context?: boolean;
}

export interface RecallNotice extends RecallInput {
  id: string;
  route: RecallRoute;
  disposition: 'placeholder' | 'notice';
}

export function larkRecallSource(
  chatId: string,
  sourceMessageId: string | undefined,
): { chatId: string; messageId: string } | undefined {
  if (!/^oc_[a-zA-Z0-9_-]{1,252}$/.test(chatId)
      || !sourceMessageId || !/^om_[a-zA-Z0-9_-]{1,252}$/.test(sourceMessageId)) return;
  return { chatId, messageId: sourceMessageId };
}

/** Shared by the daemon and its workers. Neither the source message's text nor
 * a reply destination is an identity. A message can reach several sessions. */
export class LarkTurnRecall {
  private readonly file: string;

  constructor(private readonly dataDir: string, private readonly appId: string) {
    this.file = join(dataDir, 'lark-turn-recall', createHash('sha256').update(appId).digest('hex') + '.sqlite');
  }

  private access<T>(write: boolean, run: (db: DatabaseSyncLike) => T): T | undefined {
    if (!write && !existsSync(this.file)) return;
    const create = write && !existsSync(this.file);
    if (create) mkdirSync(join(this.dataDir, 'lark-turn-recall'), { recursive: true, mode: 0o700 });
    const db = openDatabaseSyncOrThrow(this.file, { readOnly: !write });
    try {
      db.exec('PRAGMA busy_timeout = 3000');
      if (write) db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS recalls (
          chatId TEXT NOT NULL, messageId TEXT NOT NULL, PRIMARY KEY (chatId, messageId)
        );
        CREATE TABLE IF NOT EXISTS inputs (
          sessionId TEXT NOT NULL, turnId TEXT NOT NULL, chatId TEXT NOT NULL, messageId TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending',
          PRIMARY KEY (sessionId, turnId, chatId, messageId)
        );
        CREATE INDEX IF NOT EXISTS recall_input_message ON inputs(chatId, messageId);
        CREATE TABLE IF NOT EXISTS recall_input_routes (
          sessionId TEXT, turnId TEXT, chatId TEXT, messageId TEXT, route TEXT NOT NULL, context INTEGER NOT NULL,
          PRIMARY KEY (sessionId, turnId, chatId, messageId)
        );
        CREATE TABLE IF NOT EXISTS recall_current_routes (sessionId TEXT PRIMARY KEY, route TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS recall_dispositions (
          id TEXT PRIMARY KEY, chatId TEXT, messageId TEXT, sessionId TEXT, turnId TEXT, route TEXT,
          disposition TEXT NOT NULL, deferred INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL,
          UNIQUE (chatId, messageId, sessionId, route)
        );
        CREATE TABLE IF NOT EXISTS recall_consumption (id TEXT PRIMARY KEY);
      `);
      return run(db);
    } finally { db.close(); }
  }

  private transaction<T>(run: (db: DatabaseSyncLike) => T): T {
    return this.access(true, db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = run(db);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    })!;
  }

  stage(input: RecallInput): void {
    this.stageMany([input]);
  }

  stageMany(inputs: readonly RecallInput[]): void {
    if (!inputs.length) return;
    this.transaction(db => {
      const currentRoute = db.prepare('INSERT OR IGNORE INTO recall_current_routes VALUES (?,?)');
      const original = db.prepare('INSERT OR IGNORE INTO inputs (sessionId,turnId,chatId,messageId) VALUES (?,?,?,?)');
      const delivery = db.prepare(`INSERT INTO recall_input_routes VALUES (?,?,?,?,?,?)
        ON CONFLICT(sessionId,turnId,chatId,messageId) DO UPDATE SET context=MIN(context,excluded.context)`);
      for (const { sessionId, turnId, chatId, messageId, route = recallRoute(chatId), context } of inputs) {
        const key = routeKey(route);
        currentRoute.run(sessionId, key);
        original.run(sessionId, turnId, chatId, messageId);
        delivery.run(sessionId, turnId, chatId, messageId, key, context ? 1 : 0);
        this.classify(db, chatId, messageId);
      }
    });
  }

  updateRoute(sessionId: string, route: RecallRoute): void {
    if (existsSync(this.file)) this.access(true, db => db.prepare(
      'INSERT OR REPLACE INTO recall_current_routes VALUES (?,?)').run(sessionId, routeKey(route)));
  }

  recall(chatId: string, messageId: string): void {
    if (!larkRecallSource(chatId, messageId)) return;
    this.transaction(db => {
      db.prepare('INSERT OR IGNORE INTO recalls VALUES (?,?)').run(chatId, messageId);
      this.classify(db, chatId, messageId);
    });
  }

  private classify(db: DatabaseSyncLike, chatId: string, messageId: string): void {
    const recipients = db.prepare(`
      SELECT i.sessionId, i.turnId, r.route, i.state
      FROM inputs i JOIN recall_input_routes r USING(sessionId,turnId,chatId,messageId)
      JOIN recalls USING(chatId,messageId)
      WHERE i.chatId=? AND i.messageId=?
      ORDER BY (i.state = 'submitted') DESC, i.rowid`
    ).all(chatId, messageId) as Array<{ sessionId: string; turnId: string; route: string; state: string }>;
    const insert = db.prepare('INSERT OR IGNORE INTO recall_dispositions (id,chatId,messageId,sessionId,turnId,route,disposition,createdAt) VALUES (?,?,?,?,?,?,?,?)');
    for (const input of recipients) {
      const id = 'lark-recall-' + createHash('sha256')
        .update(JSON.stringify([this.appId, chatId, messageId, input.sessionId, input.route])).digest('hex');
      insert.run(id, chatId, messageId, input.sessionId, input.turnId, input.route,
        input.state === 'submitted' ? 'notice' : 'placeholder', Date.now());
    }
  }

  isRecalled(chatId: string, messageId: string): boolean {
    return this.access(false, db => !!db.prepare('SELECT 1 FROM recalls WHERE chatId=? AND messageId=?').get(chatId, messageId)) ?? false;
  }

  hasRecalls(chatId: string): boolean {
    return this.access(false, db => !!db.prepare('SELECT 1 FROM recalls WHERE chatId=? LIMIT 1').get(chatId)) ?? false;
  }

  private blocked(db: DatabaseSyncLike, sessionId: string, turnId: string, ignoredContext: readonly string[] = []): string[] {
    const rows = db.prepare(`SELECT DISTINCT i.messageId FROM inputs AS i JOIN recalls USING (chatId,messageId)
      LEFT JOIN recall_input_routes r USING(sessionId,turnId,chatId,messageId)
      WHERE i.sessionId=? AND i.turnId=? AND (COALESCE(r.context,0)=0
        OR i.messageId NOT IN (SELECT value FROM json_each(?))) ORDER BY i.messageId`)
      .all(sessionId, turnId, JSON.stringify(ignoredContext)) as { messageId: string }[];
    return rows.map(row => row.messageId);
  }

  recalledInput(sessionId: string, turnId: string): string[] {
    return this.access(false, db => this.blocked(db, sessionId, turnId, this.contextSources(db, sessionId, turnId))) ?? [];
  }

  private contextSources(db: DatabaseSyncLike, sessionId: string, turnId: string): string[] {
    return (db.prepare('SELECT messageId FROM recall_input_routes WHERE sessionId=? AND turnId=? AND context=1')
      .all(sessionId, turnId) as { messageId: string }[]).map(row => row.messageId);
  }

  recalledContext(sessionId: string, turnId: string): string[] {
    return this.access(false, db => (db.prepare(`SELECT messageId FROM recall_input_routes r
      JOIN recalls USING (chatId,messageId) WHERE sessionId=? AND turnId=? AND context=1`)
      .all(sessionId, turnId) as { messageId: string }[]).map(row => row.messageId)) ?? [];
  }

  hasInput(sessionId: string, turnId: string): boolean {
    return this.access(false, db => !!db.prepare(
      'SELECT 1 FROM inputs WHERE sessionId=? AND turnId=? LIMIT 1').get(sessionId, turnId)) ?? false;
  }

  /** At the transport handoff, classify against the tombstone in one write
   * transaction. A pre-handoff probe never creates an exposure receipt. */
  commitInput(sessionId: string, turnId: string, ignoredContext: readonly string[] = []): string[] {
    if (!this.hasInput(sessionId, turnId)) return [];
    return this.transaction(db => {
      const blocked = this.blocked(db, sessionId, turnId, ignoredContext);
      if (!blocked.length) db.prepare(`UPDATE inputs SET state='submitted'
        WHERE sessionId=? AND turnId=? AND state='pending'
          AND NOT EXISTS (SELECT 1 FROM recalls r WHERE r.chatId=inputs.chatId AND r.messageId=inputs.messageId)`)
        .run(sessionId, turnId);
      return blocked;
    });
  }

  private unread(predicate: string, ...params: string[]): RecallNotice[] {
    return this.access(false, db => {
      const rows = db.prepare(`SELECT d.* FROM recall_dispositions d
        JOIN recall_current_routes r ON r.sessionId=d.sessionId AND r.route=d.route
        LEFT JOIN recall_consumption c USING(id)
        WHERE c.id IS NULL AND (${predicate}) ORDER BY d.rowid`
      ).all(...params) as Array<Omit<RecallNotice, 'route'> & { route: string }>;
      return rows.map(({ route, ...notice }) => {
        const [chatId, topicId, revision] = JSON.parse(route) as [string, string | null, number];
        return { ...notice, route: recallRoute(chatId, topicId ? 'thread' : 'chat', topicId ?? undefined, revision) };
      });
    }) ?? [];
  }

  placeholders(sessionId: string, turnId: string): RecallNotice[] {
    return this.unread(`d.sessionId=? AND d.turnId=? AND d.disposition='placeholder' AND d.deferred=0
      AND EXISTS (SELECT 1 FROM recall_input_routes r WHERE r.sessionId=d.sessionId AND r.turnId=d.turnId
        AND r.chatId=d.chatId AND r.messageId=d.messageId AND r.context=0)`, sessionId, turnId);
  }

  pendingNotices(sessionIds: readonly string[]): RecallNotice[] {
    if (!sessionIds.length) return [];
    return this.unread(`d.sessionId IN (SELECT value FROM json_each(?))
      AND (d.disposition='notice' OR d.deferred=1 OR d.createdAt<=CAST(? AS INTEGER) OR EXISTS (
        SELECT 1 FROM recall_input_routes r WHERE r.sessionId=d.sessionId AND r.turnId=d.turnId
          AND r.chatId=d.chatId AND r.messageId=d.messageId AND r.context=1))`, JSON.stringify(sessionIds), String(Date.now() - 5_000)).slice(0, 64);
  }

  canConsume(sessionId: string, id: string): boolean {
    return this.unread('d.sessionId=? AND d.id=?', sessionId, id).length > 0;
  }

  deferPlaceholders(sessionId: string, turnId: string): void {
    this.access(true, db => db.prepare(`UPDATE recall_dispositions SET deferred=1
      WHERE sessionId=? AND turnId=? AND disposition='placeholder'`).run(sessionId, turnId));
  }

  consume(sessionId: string, id: string): void {
    this.access(true, db => db.prepare(`INSERT OR IGNORE INTO recall_consumption
      SELECT id FROM recall_dispositions WHERE sessionId=? AND id=?`).run(sessionId, id));
  }

  ownedRecalls(chatId: string, sessionId: string, route: RecallRoute): string[] {
    return this.access(false, db => (db.prepare(`SELECT messageId FROM recall_dispositions
      WHERE chatId=? AND sessionId=? AND route=?`).all(chatId, sessionId, routeKey(route)) as { messageId: string }[])
      .map(row => row.messageId)) ?? [];
  }
}

export function recalledLarkInput(ids: readonly string[]): string {
  return ids.map(id => `[BotMux: Feishu message ${id} was recalled before delivery. Its content was withdrawn. Do not act on or acknowledge it.]`).join('\n');
}

export function larkRecallNoticeRequest(notice: RecallNotice): TriggerRequest {
  return {
    source: { type: 'ui', connectorId: 'lark-recall', requestId: notice.id },
    target: { kind: 'turn', sessionId: notice.sessionId },
    envelope: {
      format: 'json', sourceName: 'BotMux Feishu recall', trusted: false,
      payload: { event: 'message_recalled', noticeId: notice.id, messageId: notice.messageId, originalTurnId: notice.turnId },
    },
    instruction: `Recall notice ${notice.id} for Feishu message ${notice.messageId}. `
      + (notice.disposition === 'placeholder' ? recalledLarkInput([notice.messageId])
        : 'Feishu withdrew a message included in your earlier input. Stop work requested only by that message. Do not repeat its content or send an acknowledgement.'),
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: { suppressFinalOutput: true },
  };
}

/** Offer durable work to the current host. IPC outcomes do not settle it. */
export async function offerLarkRecallNotices(
  store: LarkTurnRecall, sessionIds: readonly string[], offer: (notice: RecallNotice) => Promise<unknown>,
): Promise<void> {
  for (const notice of store.pendingNotices(sessionIds)) {
    if (store.canConsume(notice.sessionId, notice.id)) await offer(notice);
  }
}
