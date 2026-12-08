import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import type { TriggerRequest } from './trigger-types.js';

export interface RecallNotice {
  chatId: string;
  messageId: string;
  sessionId: string;
  turnId: string;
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

  constructor(private readonly dataDir: string, appId: string) {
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
          state TEXT NOT NULL DEFAULT 'pending', noticeOutcome TEXT,
          PRIMARY KEY (sessionId, turnId, chatId, messageId)
        );
        CREATE INDEX IF NOT EXISTS recall_input_message ON inputs(chatId, messageId);
      `);
      return run(db);
    } finally { db.close(); }
  }

  stage(input: RecallNotice): void {
    this.access(true, db => db.prepare('INSERT OR IGNORE INTO inputs (sessionId,turnId,chatId,messageId) VALUES (?,?,?,?)')
      .run(input.sessionId, input.turnId, input.chatId, input.messageId));
  }

  recall(chatId: string, messageId: string): void {
    if (!larkRecallSource(chatId, messageId)) return;
    this.access(true, db => db.prepare('INSERT OR IGNORE INTO recalls VALUES (?,?)').run(chatId, messageId));
  }

  private blocked(db: DatabaseSyncLike, sessionId: string, turnId: string): string[] {
    const rows = db.prepare(`SELECT DISTINCT i.messageId FROM inputs AS i JOIN recalls USING (chatId,messageId)
      WHERE i.sessionId=? AND i.turnId=? ORDER BY i.messageId`).all(sessionId, turnId) as { messageId: string }[];
    return rows.map(row => row.messageId);
  }

  recalledInput(sessionId: string, turnId: string): string[] {
    return this.access(false, db => this.blocked(db, sessionId, turnId)) ?? [];
  }

  hasInput(sessionId: string, turnId: string): boolean {
    return this.access(false, db => !!db.prepare(
      'SELECT 1 FROM inputs WHERE sessionId=? AND turnId=? LIMIT 1').get(sessionId, turnId)) ?? false;
  }

  /** At the transport handoff, classify against the tombstone in one write
   * transaction. A pre-handoff probe never creates an exposure receipt. */
  commitInput(sessionId: string, turnId: string): string[] {
    if (!this.hasInput(sessionId, turnId)) return [];
    return this.access(true, db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const blocked = this.blocked(db, sessionId, turnId);
        if (!blocked.length) db.prepare(`UPDATE inputs SET state='submitted'
          WHERE sessionId=? AND turnId=? AND state='pending'`).run(sessionId, turnId);
        db.exec('COMMIT');
        return blocked;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }) ?? [];
  }

  pendingNotices(sessionIds: readonly string[]): RecallNotice[] {
    if (!sessionIds.length) return [];
    return this.access(false, db => db.prepare(`
      SELECT i.chatId, i.messageId, i.sessionId, MIN(i.turnId) AS turnId
      FROM inputs AS i JOIN recalls USING (chatId,messageId)
      WHERE i.state='submitted' AND i.noticeOutcome IS NULL
        AND i.sessionId IN (SELECT value FROM json_each(?))
      GROUP BY i.chatId,i.messageId,i.sessionId ORDER BY MIN(i.rowid) LIMIT 64
    `).all(JSON.stringify(sessionIds)) as unknown as RecallNotice[]) ?? [];
  }

  settleNotice({ chatId, messageId, sessionId }: RecallNotice, outcome: 'accepted' | 'uncertain'): void {
    this.access(true, db => db.prepare(`UPDATE inputs SET noticeOutcome=?
      WHERE chatId=? AND messageId=? AND sessionId=? AND noticeOutcome IS NULL`).run(outcome, chatId, messageId, sessionId));
  }

  submittedRecalls(chatId: string): string[] {
    return this.access(false, db => {
      const rows = db.prepare(`SELECT DISTINCT i.messageId FROM inputs AS i JOIN recalls USING (chatId,messageId)
        WHERE i.chatId=? AND i.state='submitted' ORDER BY i.messageId`).all(chatId) as { messageId: string }[];
      return rows.map(row => row.messageId);
    }) ?? [];
  }
}

export function recalledLarkInput(ids: readonly string[]): string {
  return ids.map(id => `[BotMux: Feishu message ${id} was recalled before delivery. Its content was withdrawn. Do not act on or acknowledge it.]`).join('\n');
}

export function larkRecallNoticeRequest(notice: RecallNotice): TriggerRequest {
  const key = 'lark-recall:' + createHash('sha256')
    .update(JSON.stringify([notice.chatId, notice.messageId, notice.sessionId])).digest('hex');
  return {
    source: { type: 'ui', connectorId: 'lark-recall', requestId: key },
    target: { kind: 'turn', sessionId: notice.sessionId },
    envelope: {
      format: 'json', sourceName: 'BotMux Feishu recall', trusted: false,
      payload: { event: 'message_recalled', messageId: notice.messageId, originalTurnId: notice.turnId },
    },
    instruction: 'Feishu withdrew a message included in your earlier input. Stop any remaining work requested only by that message. Do not repeat its content or send an acknowledgement for this notice.',
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: { turnIdempotencyKey: key, suppressFinalOutput: true },
  };
}
