import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { isFeishuSourceMessageId } from './feishu-input-fragments.js';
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
  disposition: 'placeholder' | 'notice' | 'unknown';
}

export function larkRecallSource(
  chatId: string,
  sourceMessageId: string | undefined,
): { chatId: string; messageId: string } | undefined {
  if (!/^oc_[a-zA-Z0-9_-]{1,252}$/.test(chatId)
      || !isFeishuSourceMessageId(sourceMessageId)) return;
  return { chatId, messageId: sourceMessageId };
}

/** Shared by the daemon and its workers. Neither the source message's text nor
 * a reply destination is an identity. A message can reach several sessions. */
export class LarkTurnRecall {
  private readonly file: string;
  private noticeCursor = 0;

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
        CREATE TABLE IF NOT EXISTS recall_write_attempts (
          sessionId TEXT NOT NULL, turnId TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
          target TEXT NOT NULL, omitted TEXT NOT NULL, included TEXT NOT NULL, consumeIds TEXT NOT NULL, phase TEXT NOT NULL,
          PRIMARY KEY (sessionId, turnId)
        );
        CREATE TABLE IF NOT EXISTS recall_native_admissions (
          sessionId TEXT NOT NULL, turnId TEXT NOT NULL, id TEXT PRIMARY KEY,
          target TEXT NOT NULL, nativeTurnId TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS recall_native_admissions_turn ON recall_native_admissions(sessionId,turnId);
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

  stageForCurrentRoute(input: RecallInput, topicId?: string): void {
    const saved = this.access(false, db => db.prepare('SELECT route FROM recall_current_routes WHERE sessionId=?')
      .get(input.sessionId) as { route: string } | undefined);
    const [chatId, topic, revision] = saved ? JSON.parse(saved.route) as [string, string | null, number]
      : [input.chatId, topicId, 1] as const;
    this.stage({ ...input, route: { chatId, topicId: topic ?? undefined, revision } });
  }

  stageMany(inputs: readonly RecallInput[]): void {
    if (!inputs.length) return;
    this.transaction(db => {
      const currentRoute = db.prepare('INSERT OR IGNORE INTO recall_current_routes VALUES (?,?)');
      const original = db.prepare('INSERT OR IGNORE INTO inputs (sessionId,turnId,chatId,messageId) VALUES (?,?,?,?)');
      const delivery = db.prepare(`INSERT INTO recall_input_routes VALUES (?,?,?,?,?,?)
        ON CONFLICT(sessionId,turnId,chatId,messageId) DO UPDATE SET context=MIN(context,excluded.context),
          route=CASE WHEN (SELECT state FROM inputs i WHERE i.sessionId=excluded.sessionId AND i.turnId=excluded.turnId
            AND i.chatId=excluded.chatId AND i.messageId=excluded.messageId)='pending' THEN excluded.route ELSE route END`);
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
    this.recallMany(chatId, [messageId]);
  }

  recallMany(chatId: string, messageIds: readonly string[]): void {
    const ids = messageIds.filter(id => larkRecallSource(chatId, id));
    if (!ids.length) return;
    this.transaction(db => {
      const insert = db.prepare('INSERT OR IGNORE INTO recalls VALUES (?,?)');
      for (const id of ids) {
        insert.run(chatId, id);
        this.classify(db, chatId, id);
      }
    });
  }

  private classify(db: DatabaseSyncLike, chatId: string, messageId: string): void {
    const recipients = db.prepare(`
      SELECT i.sessionId, i.turnId, r.route, i.state
      FROM inputs i JOIN recall_input_routes r USING(sessionId,turnId,chatId,messageId)
      JOIN recalls USING(chatId,messageId)
      WHERE i.chatId=? AND i.messageId=?
        AND (i.state IN ('queued', 'submitted') OR NOT EXISTS (SELECT 1 FROM recall_write_attempts a
          WHERE a.sessionId=i.sessionId
            AND (a.turnId=i.turnId OR i.turnId IN (SELECT value FROM json_each(a.omitted, '$.turns')))
            AND i.messageId NOT IN (SELECT value FROM json_each(CASE json_type(a.omitted)
              WHEN 'array' THEN a.omitted ELSE json_extract(a.omitted, '$.omitted') END))))
      ORDER BY (i.state IN ('queued', 'submitted')) DESC, (i.state = 'unknown') DESC, i.rowid`
    ).all(chatId, messageId) as Array<{ sessionId: string; turnId: string; route: string; state: string }>;
    const insert = db.prepare('INSERT OR IGNORE INTO recall_dispositions (id,chatId,messageId,sessionId,turnId,route,disposition,createdAt) VALUES (?,?,?,?,?,?,?,?)');
    for (const input of recipients) {
      const id = 'lark-recall-' + createHash('sha256')
        .update(JSON.stringify([this.appId, chatId, messageId, input.sessionId, input.route])).digest('hex');
      insert.run(id, chatId, messageId, input.sessionId, input.turnId, input.route,
        input.state === 'submitted' || input.state === 'queued' ? 'notice' : input.state === 'unknown' ? 'unknown' : 'placeholder', Date.now());
    }
  }

  /** Read a whole packet with one SQLite snapshot, including the unknown
   * source policy. A packet may carry up to 1,024 separate fragments. */
  packetRecalls(chatId: string, ids: readonly string[]) {
    return this.access(false, db => {
      const rows = db.prepare(`SELECT messageId FROM recalls WHERE chatId=? AND messageId IN
        (SELECT value FROM json_each(?)) UNION ALL SELECT NULL WHERE EXISTS
        (SELECT 1 FROM recalls WHERE chatId=?)`).all(chatId, JSON.stringify(ids), chatId) as { messageId: string | null }[];
      return { recalled: rows.flatMap(row => row.messageId ?? []), omitUnknown: rows.length > 0 };
    }) ?? { recalled: [], omitUnknown: false };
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

  beginAttempt(sessionId: string, turnId: string, id: string, target: string, omitted: readonly string[],
    consumeIds: readonly string[] = [], unknownSourceChat?: string, memberTurnIds: readonly string[] = []): void {
    this.transaction(db => {
      const turns = [...new Set([turnId, ...memberTurnIds])];
      const included = turns.flatMap(member => this.includedSources(db, sessionId, member, omitted)
        .map(source => ({ ...source, turnId: member })));
      db.prepare(`INSERT INTO recall_write_attempts VALUES (?,?,?,?,?,?,?,'draft')`)
        .run(sessionId, turnId, id, target, JSON.stringify(turns.length > 1 || unknownSourceChat
          ? { omitted, unknownSourceChat, turns } : omitted),
          JSON.stringify(included), JSON.stringify(consumeIds));
    });
  }

  getAttempt(sessionId: string, turnId: string): { id: string; target: string; phase: string } | undefined {
    // Open writable so a previous-version file gets the attempt table before
    // a restored worker tries to reconcile its first record.
    if (!existsSync(this.file)) return;
    return this.access(true, db => db.prepare(`SELECT id,target,phase FROM recall_write_attempts WHERE sessionId=? AND turnId=?`)
      .get(sessionId, turnId) as { id: string; target: string; phase: string } | undefined);
  }

  hasAttempt(sessionId: string, turnId: string): boolean {
    return this.access(false, db => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_write_attempts'").get()
      && !!db.prepare('SELECT 1 FROM recall_write_attempts WHERE sessionId=? AND turnId=?').get(sessionId, turnId)) ?? false;
  }

  attempts(sessionId: string): { id: string; turnId: string; target: string; phase: string }[] {
    if (!existsSync(this.file)) return [];
    return this.access(true, db => db.prepare(`SELECT id,turnId,target,phase FROM recall_write_attempts WHERE sessionId=?`)
      .all(sessionId) as { id: string; turnId: string; target: string; phase: string }[]) ?? [];
  }

  hasConfirmedSubmission(sessionId: string, turnId: string): boolean {
    return this.access(false, db => {
      if (db.prepare(`SELECT 1 FROM inputs WHERE sessionId=? AND turnId=? AND state='submitted'
        UNION ALL SELECT 1 FROM recall_consumption WHERE id=? LIMIT 1`).get(sessionId, turnId, turnId)) return true;
      return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='recall_native_admissions'").get()
        && !!db.prepare('SELECT 1 FROM recall_native_admissions WHERE sessionId=? AND turnId=?').get(sessionId, turnId);
    }) ?? false;
  }

  hasNativeAdmission(sessionId: string, turnId: string, id: string, target: string, nativeTurnId: string): boolean {
    return this.access(false, db => !!db.prepare(`SELECT 1 FROM recall_native_admissions
      WHERE sessionId=? AND turnId=? AND id=? AND target=? AND nativeTurnId=?`).get(sessionId, turnId, id, target, nativeTurnId)) ?? false;
  }

  hasUnknownSubmission(sessionId: string, turnId: string): boolean {
    return this.access(false, db => !!db.prepare(`SELECT 1 FROM inputs
      WHERE sessionId=? AND turnId=? AND state='unknown' LIMIT 1`).get(sessionId, turnId)) ?? false;
  }

  markAttemptSubmitting(id: string): void {
    this.setAttemptPhase(id, 'submitting');
  }

  markAttemptDraft(id: string): void {
    this.setAttemptPhase(id, 'draft');
  }

  private setAttemptPhase(id: string, phase: 'draft' | 'submitting'): void {
    this.access(true, db => db.prepare('UPDATE recall_write_attempts SET phase=? WHERE id=?').run(phase, id));
  }

  /** A native enqueue makes a Feishu recall a notice. Keep the write attempt
   * and its pending notices until native consumption or process-exit recovery. */
  recordNativeQueueAdmission(sessionId: string, attemptId: string): void {
    if (!existsSync(this.file)) return;
    this.transaction(db => {
      const attempt = db.prepare(`SELECT turnId,included FROM recall_write_attempts WHERE sessionId=? AND id=?`)
        .get(sessionId, attemptId) as { turnId: string; included: string } | undefined;
      if (!attempt) return;
      const included = JSON.parse(attempt.included) as { chatId: string; messageId: string; turnId?: string }[];
      for (const source of included) {
        this.recordSubmissionInTransaction(db, sessionId, source.turnId ?? attempt.turnId, [source], 'queued');
      }
    });
  }

  /** Keep the last local read and the synchronous irreversible write in one
   * SQLite serialization window. The durable attempt already exists if the
   * process dies while the write result is still unknown. */
  submitAtBoundary(
    sessionId: string, turnId: string, attemptId: string, onVeto: () => never,
    write: () => void | boolean,
  ): void | boolean {
    return this.submitBatchAtBoundary(sessionId, [{ turnId, attemptId }], onVeto, write);
  }

  submitBatchAtBoundary<T>(
    sessionId: string,
    inputs: readonly { turnId: string; attemptId: string; target?: string }[],
    onVeto: () => never,
    write: () => T,
  ): T {
    return this.transaction(db => {
      for (const { turnId, attemptId, target } of inputs) {
        const attempt = db.prepare('SELECT omitted,consumeIds,target FROM recall_write_attempts WHERE sessionId=? AND turnId=? AND id=?')
          .get(sessionId, turnId, attemptId) as { omitted: string; consumeIds: string; target: string } | undefined;
        if (!attempt || (target !== undefined && attempt.target !== target)
          || !this.routeIsCurrentInTransaction(db, sessionId, turnId)) return onVeto();
        const snapshot = JSON.parse(attempt.omitted) as string[] | { omitted: string[]; unknownSourceChat?: string; turns?: string[] };
        const omitted = Array.isArray(snapshot) ? snapshot : snapshot.omitted;
        const turns = Array.isArray(snapshot) ? [turnId] : snapshot.turns ?? [turnId];
        if ((!Array.isArray(snapshot) && snapshot.unknownSourceChat
          && db.prepare('SELECT 1 FROM recalls WHERE chatId=? LIMIT 1').get(snapshot.unknownSourceChat))
          || turns.some(id => !this.routeIsCurrentInTransaction(db, sessionId, id)
            || this.blocked(db, sessionId, id).some(source => !omitted.includes(source)))
          || db.prepare(`SELECT 1 FROM json_each(?) id WHERE NOT EXISTS (
          SELECT 1 FROM recall_dispositions d JOIN recall_current_routes r USING(sessionId)
            LEFT JOIN recall_consumption c ON c.id=d.id
            WHERE d.id=id.value AND d.sessionId=? AND d.route=r.route AND c.id IS NULL) LIMIT 1`)
            .get(attempt.consumeIds, sessionId)) return onVeto();
      }
      return write();
    });
  }

  resolveAttempt(sessionId: string, id: string, outcome: 'submitted' | 'untouched' | 'unknown', nativeTurnId?: string): void {
    this.transaction(db => {
      const attempt = db.prepare(`SELECT turnId,target,included,omitted,consumeIds FROM recall_write_attempts WHERE sessionId=? AND id=?`)
        .get(sessionId, id) as { turnId: string; target: string; included: string; omitted: string; consumeIds: string } | undefined;
      if (!attempt) return;
      const included = JSON.parse(attempt.included) as { chatId: string; messageId: string; turnId?: string }[];
      const snapshot = JSON.parse(attempt.omitted) as string[] | { turns?: string[] };
      const turns = Array.isArray(snapshot) ? [attempt.turnId] : snapshot.turns ?? [attempt.turnId];
      db.prepare('DELETE FROM recall_write_attempts WHERE id=?').run(id);
      if (outcome === 'submitted') {
        if (nativeTurnId) db.prepare('INSERT INTO recall_native_admissions VALUES (?,?,?,?,?)')
          .run(sessionId, attempt.turnId, id, attempt.target, nativeTurnId);
        for (const turn of turns) {
          this.recordSubmissionInTransaction(db, sessionId, turn, included.filter(source => (source.turnId ?? attempt.turnId) === turn));
        }
        db.prepare(`INSERT OR IGNORE INTO recall_consumption SELECT id FROM recall_dispositions
          WHERE sessionId=? AND id IN (SELECT value FROM json_each(?))`).run(sessionId, attempt.consumeIds);
      } else {
        if (outcome === 'unknown') {
          const setUnknown = db.prepare(`UPDATE inputs SET state='unknown'
            WHERE sessionId=? AND turnId=? AND chatId=? AND messageId=? AND state='pending'`);
          for (const source of included) {
            setUnknown.run(sessionId, source.turnId ?? attempt.turnId, source.chatId, source.messageId);
          }
        }
        const sources = db.prepare('SELECT DISTINCT chatId,messageId FROM inputs WHERE sessionId=? AND turnId IN (SELECT value FROM json_each(?))')
          .all(sessionId, JSON.stringify(turns)) as { chatId: string; messageId: string }[];
        for (const { chatId, messageId } of sources) this.classify(db, chatId, messageId);
      }
    });
  }

  /** Compare against the snapshot used to render the actual deliverable. */
  checkInput(sessionId: string, turnId: string, redactedContext: readonly string[] = []): string[] {
    return this.access(false, db => this.blocked(db, sessionId, turnId, redactedContext)) ?? [];
  }

  /** Record observed native submission of the sources included in the write.
   * A tombstone arriving after the physical write still classifies as a notice. */
  recordSubmission(sessionId: string, turnId: string, omitted: readonly string[] = []): void {
    if (!this.hasInput(sessionId, turnId)) return;
    this.transaction(db => this.recordSubmissionInTransaction(db, sessionId, turnId,
      this.includedSources(db, sessionId, turnId, omitted)));
  }

  private includedSources(db: DatabaseSyncLike, sessionId: string, turnId: string, omitted: readonly string[]) {
    return db.prepare(`SELECT chatId,messageId FROM inputs WHERE sessionId=? AND turnId=?
      AND messageId NOT IN (SELECT value FROM json_each(?))`).all(sessionId, turnId, JSON.stringify(omitted)) as {
        chatId: string; messageId: string;
      }[];
  }

  private recordSubmissionInTransaction(
    db: DatabaseSyncLike, sessionId: string, turnId: string, included: readonly { chatId: string; messageId: string }[],
    state: 'queued' | 'submitted' = 'submitted',
  ) {
    const record = db.prepare(`UPDATE inputs SET state=? WHERE sessionId=? AND turnId=? AND chatId=? AND messageId=?
      AND state!='submitted'`);
    for (const { chatId, messageId } of included) {
      record.run(state, sessionId, turnId, chatId, messageId);
      db.prepare(`UPDATE recall_dispositions SET disposition='notice'
        WHERE sessionId=? AND chatId=? AND messageId=? AND disposition='placeholder'
        AND id NOT IN (SELECT id FROM recall_consumption)
        AND EXISTS (SELECT 1 FROM recall_input_routes r WHERE r.sessionId=? AND r.turnId=?
          AND r.chatId=? AND r.messageId=? AND r.route=recall_dispositions.route)`)
        .run(sessionId, chatId, messageId, sessionId, turnId, chatId, messageId);
      this.classify(db, chatId, messageId);
    }
  }

  /** A route revision can advance while an input is still unwritten: a native
   * /clear or /resume, an adopt or an import in the same chat or topic. Such an
   * input still belongs to that destination and moves to its current revision.
   * An input whose chat or topic changed stays on its original route. Returns
   * whether every source of the turn is now on the current route. */
  bindUnwrittenInputToCurrentRoute(sessionId: string, turnId: string): boolean {
    if (this.routeIsCurrent(sessionId, turnId)) return true;
    return this.transaction(db => {
      const current = db.prepare('SELECT route FROM recall_current_routes WHERE sessionId=?')
        .get(sessionId) as { route: string } | undefined;
      if (!current) return true;
      const [chatId, topicId] = JSON.parse(current.route) as [string, string | null, number];
      const stale = db.prepare(`SELECT r.chatId, r.messageId, r.route, i.state FROM recall_input_routes r
        JOIN inputs i USING(sessionId,turnId,chatId,messageId) WHERE r.sessionId=? AND r.turnId=? AND r.route!=?`)
        .all(sessionId, turnId, current.route) as { chatId: string; messageId: string; route: string; state: string }[];
      const movable = stale.filter(row => {
        const [rowChat, rowTopic] = JSON.parse(row.route) as [string, string | null, number];
        return row.state === 'pending' && rowChat === chatId && (rowTopic ?? null) === (topicId ?? null);
      });
      if (movable.length !== stale.length) return false;
      const update = db.prepare('UPDATE recall_input_routes SET route=? WHERE sessionId=? AND turnId=? AND chatId=? AND messageId=?');
      for (const row of movable) {
        update.run(current.route, sessionId, turnId, row.chatId, row.messageId);
        this.classify(db, row.chatId, row.messageId);
      }
      return true;
    });
  }

  routeIsCurrent(sessionId: string, turnId: string): boolean {
    return this.access(false, db => this.routeIsCurrentInTransaction(db, sessionId, turnId)) ?? true;
  }

  private routeIsCurrentInTransaction(db: DatabaseSyncLike, sessionId: string, turnId: string): boolean {
    return !db.prepare(`SELECT 1 FROM recall_input_routes i
      LEFT JOIN recall_current_routes r USING(sessionId)
      WHERE i.sessionId=? AND i.turnId=? AND (r.route IS NULL OR i.route!=r.route) LIMIT 1`).get(sessionId, turnId);
  }

  private unread(predicate: string, ...params: (string | number)[]): (RecallNotice & { cursor: number })[] {
    return this.access(false, db => {
      const rows = db.prepare(`SELECT d.*, d.rowid AS cursor FROM recall_dispositions d
        JOIN recall_current_routes r ON r.sessionId=d.sessionId AND r.route=d.route
        LEFT JOIN recall_consumption c USING(id)
        WHERE c.id IS NULL AND (${predicate}) ORDER BY d.rowid LIMIT 64`
      ).all(...params) as Array<Omit<RecallNotice, 'route'> & { route: string; cursor: number }>;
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
    if (!sessionIds.length) {
      this.noticeCursor = 0;
      return [];
    }
    const eligible = `d.sessionId IN (SELECT value FROM json_each(?))
      AND (d.disposition IN ('notice','unknown') OR d.deferred=1 OR d.createdAt<=CAST(? AS INTEGER) OR EXISTS (
        SELECT 1 FROM recall_input_routes r WHERE r.sessionId=d.sessionId AND r.turnId=d.turnId
          AND r.chatId=d.chatId AND r.messageId=d.messageId AND r.context=1))`;
    const params = [JSON.stringify(sessionIds), Date.now() - 5_000] as const;
    const after = this.unread(`${eligible} AND d.rowid>?`, ...params, this.noticeCursor);
    const wrapped = after.length < 64 && this.noticeCursor
      ? this.unread(`${eligible} AND d.rowid<=?`, ...params, this.noticeCursor).slice(0, 64 - after.length)
      : [];
    const batch = [...after, ...wrapped];
    this.noticeCursor = batch.at(-1)?.cursor ?? 0;
    return batch.map(({ cursor, ...notice }) => notice);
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
        : notice.disposition === 'unknown'
          ? 'Feishu withdrew this message. If it reached this conversation, stop work requested only by it. Do not repeat its content or send an acknowledgement.'
          : 'Feishu withdrew this message. Do not quote it or act on it. Stop work requested only by it and send no acknowledgement.'),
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
