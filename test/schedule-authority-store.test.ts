import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { __setScheduleAuthorityBeforeCommitTestHook, ScheduleAuthorityStore,
  scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import { computeInputHash } from '../src/utils/canonical-input-hash.js';
import { canonicalScheduleInput } from '../src/services/schedule-store.js';
import type { ScheduledTask } from '../src/types.js';
import * as sqliteCompat from '../src/services/sqlite-compat.js';
import { scheduledTaskPersonOf } from '../src/core/lark-user-owner-fallback.js';

const APP = 'cli_target';
function task(id = 'a1b2c3d4', patch: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id,
    name: 'poll',
    schedule: 'every 30m',
    parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
    prompt: 'check status',
    workingDir: '/repo',
    chatId: 'oc_chat',
    scope: 'chat',
    executionPosition: 'top-level',
    larkAppId: APP,
    enabled: true,
    createdAt: '2026-09-28T00:00:00.000Z',
    nextRunAt: '2026-09-28T00:30:00.000Z',
    ...patch,
  };
}

function createLegacyAuthorityDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE schedule_authority_tasks (
      schema_version INTEGER NOT NULL CHECK(schema_version = 1),
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('legacy','direct','delegated')),
      state TEXT NOT NULL CHECK(state IN ('active','paused','completed','revoked')),
      task_json TEXT NOT NULL,
      canonical_hash TEXT NOT NULL,
      control_open_id TEXT,
      control_union_id TEXT,
      run_scopes_json TEXT NOT NULL DEFAULT '[]',
      grant_id TEXT,
      request_hash TEXT,
      source_message_id TEXT,
      source_session_id TEXT,
      target_turn_id TEXT,
      target_generation INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id),
      UNIQUE (grant_id)
    );
  `);
  return db;
}

let dataDir: string;
let store: ScheduleAuthorityStore;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'schedule-authority-'));
  store = ScheduleAuthorityStore.open(dataDir);
});
afterEach(() => {
  vi.restoreAllMocks();
  __setScheduleAuthorityBeforeCommitTestHook(undefined);
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('host-only schedule authority store', () => {
  it('rejects newly created or changed mixed recipients at the authority boundary', () => {
    store.initializeApp(APP, []);
    const mixed = { users: ['ou_new'], chats: ['oc_new'] };
    expect(() => store.createDirect(task('newmixed', { resultDelivery: mixed })))
      .toThrow('schedule_result_mixed_unsupported');
    store.createDirect(task('ordinary'));
    expect(() => store.updateTask(APP, 'ordinary', current => ({ ...current, resultDelivery: mixed })))
      .toThrow('schedule_result_mixed_unsupported');
  });
  it('keeps old mixed-recipient records readable without blocking other tasks or edits', () => {
    store.initializeApp(APP, []);
    store.createDirect(task('mixedold'));
    store.createDirect(task('ordinary'));
    const original = store.getRecord(APP, 'mixedold')!.task;
    const legacy = { users: ['ou_legacy'], chats: ['oc_legacy'] };
    const mixed = { ...original, resultDelivery: legacy };
    // This hash is the baseline wire format: both recipient arrays were legal.
    const hash = computeInputHash({ ...canonicalScheduleInput(original), resultDelivery: legacy });
    const raw = new DatabaseSync(scheduleAuthorityDbPath(dataDir));
    try { raw.prepare('UPDATE schedule_authority_tasks SET task_json = ?, canonical_hash = ?, updated_at = ? WHERE app_id = ? AND task_id = ?')
      .run(JSON.stringify(mixed), hash, '2026-12-21T00:00:01.000Z', APP, mixed.id); } finally { raw.close(); }
    expect(() => store.getRecord(APP, mixed.id)).not.toThrow();
    expect(store.listTasks(APP).map(t => t.id).sort()).toEqual(['mixedold', 'ordinary']);
    expect(() => store.updateTask(APP, mixed.id, current => ({ ...current, lastStatus: 'error' }))).not.toThrow();
    store.updateTask(APP, mixed.id, current => ({ ...current, resultDelivery: { users: ['ou_new'], chats: [] } }));
    expect(store.getRecord(APP, mixed.id)?.task.resultDelivery).toEqual({ users: ['ou_new'], chats: [] });
  });
  it('freezes the one-time legacy inventory and never admits later unknown rows', () => {
    store.initializeApp(APP, [task('legacy01', { ownerOpenId: 'ou_old', ownerUnionId: 'on_old' })]);
    store.initializeApp(APP, [task('forged01')]);
    expect(store.getRecord(APP, 'legacy01')).toMatchObject({ kind: 'legacy', state: 'active' });
    expect(store.getRecord(APP, 'forged01')).toBeUndefined();
    expect(() => store.initializeApp(APP, [{ id: 'bad' } as ScheduledTask])).not.toThrow();
  });

  it('requires an explicit app for direct authoritative creates', () => {
    store.initializeApp(APP, []);
    expect(() => store.createDirect(task('noapp001', { larkAppId: undefined })))
      .toThrow('schedule_authority_app_required');
  });

  it('allows creating more than 20 tasks in one turn without per-owner or per-turn quota, replaying identical ids', () => {
    store.initializeApp(APP, []);
    const turn = (turnId: string) => ({
      turnId,
      targetGeneration: 4,
      sourceSessionId: 's1',
      installationKey: 'inst-1',
      tenantKey: 'tenant-1',
      spaceKey: 'default:inst-1:cli_target:oc_chat',
      managementScope: 'chat' as const,
      fixedRootMessageId: null,
    });
    for (let i = 0; i < 25; i++) {
      const id = `aa0000${i.toString(16).padStart(2, '0')}`;
      const created = store.createDirectWithReplay(task(id, {
        ownerAccess: 'talk', ownerOpenId: 'ou_alice', ownerUnionId: 'on_alice',
      }), turn('same-turn'));
      expect(created.replay).toBe(false);
      expect(created.task.id).toBe(id);
    }
    const replay = store.createDirectWithReplay(task('aa000000', {
      ownerAccess: 'talk', ownerOpenId: 'ou_alice', ownerUnionId: 'on_alice',
    }), turn('same-turn'));
    expect(replay.replay).toBe(true);
    expect(store.getRecord(APP, 'aa000000')?.targetGeneration).toBe(4);
    expect(store.getScopeBinding(APP, 'aa000000')).toMatchObject({
      installationKey: 'inst-1',
      tenantKey: 'tenant-1',
      spaceKey: 'default:inst-1:cli_target:oc_chat',
      managementScope: 'chat',
    });
    expect(store.listMutationAudit(APP, 'aa000000')).toHaveLength(1);
    expect(() => store.createDirectWithReplay(task('aa000000', {
      prompt: 'different prompt',
      ownerAccess: 'talk', ownerOpenId: 'ou_alice', ownerUnionId: 'on_alice',
    }), turn('same-turn'))).toThrow('schedule_task_id_conflict');
  });

  it('writes direct tasks atomically with scope binding and audit, and invalidates legacy delegated auth permanently on edit', () => {
    store.initializeApp(APP, []);
    const raw = new DatabaseSync(scheduleAuthorityDbPath(dataDir));
    try {
      raw.prepare(`
        INSERT INTO schedule_authority_tasks
          (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
           control_open_id, control_union_id, credential_open_id, run_scopes_json, self_manage,
           grant_id, request_hash, source_message_id, source_session_id, target_turn_id, target_generation,
           created_at, updated_at)
        VALUES (1, ?, 'legdel01', 'delegated', 'active', ?, ?, 'ou_user_target', 'on_user', 'ou_user_source',
                '["bytedcli"]', 1, 'dispatch:delivery-1:cli_target', 'sha256:req1', 'om_kickoff',
                'source-session', 'om_kickoff', 3, '2026-09-28T00:00:00.000Z', '2026-09-28T00:00:00.000Z')
      `).run(APP, JSON.stringify(task('legdel01')), computeInputHash(canonicalScheduleInput(task('legdel01'))));
    } finally { raw.close(); }

    expect(store.getRecord(APP, 'legdel01')).toMatchObject({
      kind: 'delegated', state: 'active', runScopes: ['bytedcli'],
      credentialOpenId: 'ou_user_source', selfManage: true,
    });
    expect(store.getRecord(APP, 'legdel01')?.delegationInvalidated).toBeUndefined();
    // Editing the task definition unbinds legacy personal authority permanently.
    store.updateTask(APP, 'legdel01', current => ({ ...current, prompt: 'updated prompt' }), undefined, undefined, {
      sessionId: 's2', turnId: 't2', dispatchAttempt: 1, workerGeneration: 2, action: 'update',
    });
    expect(store.getRecord(APP, 'legdel01')).toMatchObject({
      kind: 'delegated', state: 'active', runScopes: [],
      selfManage: false, delegationInvalidated: true,
    });
    expect(store.getRecord(APP, 'legdel01')?.credentialOpenId).toBeUndefined();
    // Reverting back to the original text must NOT revive invalidated personal authority.
    store.updateTask(APP, 'legdel01', current => ({ ...current, prompt: 'check status' }));
    expect(store.getRecord(APP, 'legdel01')).toMatchObject({
      runScopes: [], selfManage: false, delegationInvalidated: true,
    });
    expect(store.getRecord(APP, 'legdel01')?.credentialOpenId).toBeUndefined();
    expect(store.isDelegationInvalidated(APP, 'legdel01')).toBe(true);
    expect(store.revoke(APP, 'legdel01')).toBe(true);
    expect(store.getRecord(APP, 'legdel01')?.state).toBe('revoked');
  });

  it('lets one turn create multiple canonical tasks via direct write and rejects a reused task id', () => {
    store.initializeApp(APP, []);
    const turn = { turnId: 'om_1', targetGeneration: 1, sourceSessionId: 's1', sourceMessageId: 'om_1' };
    expect(store.createDirectWithReplay(task(), turn)).toMatchObject({ replay: false, task: { id: 'a1b2c3d4' } });
    expect(store.createDirectWithReplay(task('deadbeef'), turn)).toMatchObject({ replay: false, task: { id: 'deadbeef' } });
    expect(() => store.createDirectWithReplay(task('a1b2c3d4', { prompt: 'changed' }), turn))
      .toThrow('schedule_task_id_conflict');
  });

  it('keeps owner-fallback person detection aligned with live authority and revocation', () => {
    store.initializeApp(APP, []);
    const direct = task('direct01', {
      parsed: { kind: 'once', runAt: '2026-09-28T00:00:00.000Z', display: 'once' },
    });
    store.createDirect(direct);
    expect(scheduledTaskPersonOf(store.getRecord(APP, direct.id))).toBe('none');

    store.updateTask(APP, direct.id, current => ({ ...current, enabled: false, disabledReason: 'manual' }));
    expect(store.getRecord(APP, direct.id)?.state).toBe('paused');
    expect(scheduledTaskPersonOf(store.getRecord(APP, direct.id))).toBe('none');

    store.updateTask(APP, direct.id, current => ({ ...current, disabledReason: 'once_completed' }));
    expect(store.getRecord(APP, direct.id)?.state).toBe('completed');
    expect(scheduledTaskPersonOf(store.getRecord(APP, direct.id))).toBe('none');

    expect(store.revoke(APP, direct.id)).toBe(true);
    expect(store.getRecord(APP, direct.id)?.state).toBe('revoked');
    expect(scheduledTaskPersonOf(store.getRecord(APP, direct.id))).toBe('unknown');

    const legacyApp = 'cli_legacy';
    store.initializeApp(legacyApp, [task('legacy01', { larkAppId: legacyApp })]);
    expect(store.getRecord(legacyApp, 'legacy01')).toMatchObject({ kind: 'legacy', state: 'active' });
    expect(scheduledTaskPersonOf(store.getRecord(legacyApp, 'legacy01'))).toBe('none');
  });

  it('persists the requester message separately from its execution turn', () => {
    store.createDirect(task('aabb1234'), {
      turnId: 'trg_proposal_verified',
      sourceMessageId: 'om_request', sourceSessionId: 'session_request',
      targetGeneration: 2,
    });
    expect(store.getRecord(APP, 'aabb1234')).toMatchObject({
      kind: 'direct',
      sourceMessageId: 'om_request', sourceSessionId: 'session_request',
      targetTurnId: 'trg_proposal_verified',
      targetGeneration: 2,
    });
  });

  it('accepts ownerless legacy rows but refuses an explicit app mismatch before the marker', () => {
    const ownerless = task('owner000', { larkAppId: undefined });
    const mismatched = task('wrongapp', { larkAppId: 'cli_other' });
    expect(() => store.initializeApp(APP, [ownerless, mismatched]))
      .toThrow('schedule_authority_app_mismatch');
    expect(store.isInitialized(APP)).toBe(false);
    expect(store.listTasks(APP)).toEqual([]);

    store.initializeApp(APP, [ownerless]);
    expect(store.isInitialized(APP)).toBe(true);
    expect(store.listTasks(APP)).toEqual([ownerless]);
  });

  it('allows idempotent direct replay across reopening without per-turn quotas', () => {
    store.initializeApp(APP, []);
    const turn = { turnId: 'om_1', targetGeneration: 1, sourceSessionId: 's1' };
    expect(store.createDirectWithReplay(task(), turn)).toMatchObject({ replay: false });
    expect(store.createDirectWithReplay(task('deadbeef'), turn)).toMatchObject({ replay: false });
    expect(store.createDirectWithReplay(task(), turn)).toMatchObject({ replay: true });
    store.close();
    store = ScheduleAuthorityStore.open(dataDir);
    expect(store.createDirectWithReplay(task(), turn)).toMatchObject({ replay: true });
  });

  it.each([false, true])('rebuilds legacy grant uniqueness (existing control columns: %s)', withControlColumns => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'schedule-authority-legacy-'));
    const path = scheduleAuthorityDbPath(legacyDir);
    const legacyDb = createLegacyAuthorityDb(path);
    const preserved = task('legacy01');
    legacyDb.prepare(`
      INSERT INTO schedule_authority_tasks
        (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
         run_scopes_json, created_at, updated_at)
      VALUES (1, ?, ?, 'legacy', 'active', ?, ?, '[]', ?, ?)
    `).run(
      APP, preserved.id, JSON.stringify(preserved),
      computeInputHash(canonicalScheduleInput(preserved)), preserved.createdAt, preserved.createdAt,
    );
    const receipt = task('receipt1');
    legacyDb.prepare(`
      INSERT INTO schedule_authority_tasks
        (schema_version, app_id, task_id, kind, state, task_json, canonical_hash,
         control_open_id, control_union_id, run_scopes_json, grant_id, request_hash,
         source_message_id, source_session_id, target_turn_id, target_generation,
         created_at, updated_at)
      VALUES (1, ?, ?, 'delegated', 'revoked', ?, ?, 'ou_old', 'on_old', '["bytedcli"]',
              'prior-grant', 'prior-hash', 'om_old', 'old-session', 'old-turn', 7, ?, ?)
    `).run(APP, receipt.id, JSON.stringify(receipt), computeInputHash(canonicalScheduleInput(receipt)),
      receipt.createdAt, '2026-09-29T00:00:00.000Z');
    if (withControlColumns) {
      legacyDb.exec(`
        ALTER TABLE schedule_authority_tasks ADD COLUMN credential_open_id TEXT;
        ALTER TABLE schedule_authority_tasks ADD COLUMN self_manage INTEGER NOT NULL DEFAULT 0;
        UPDATE schedule_authority_tasks SET credential_open_id = 'ou_credential', self_manage = 1
        WHERE task_id = 'receipt1';
      `);
    }
    const originalRows = legacyDb.prepare('SELECT * FROM schedule_authority_tasks').all();
    legacyDb.close();

    let migrated: ScheduleAuthorityStore | undefined;
    try {
      migrated = ScheduleAuthorityStore.open(legacyDir);
      migrated.initializeApp(APP, []);
      expect(migrated.getRecord(APP, preserved.id)).toMatchObject({
        kind: 'legacy', task: { id: preserved.id }, runScopes: [], selfManage: false,
      });
      expect(migrated.getRecord(APP, receipt.id)).toMatchObject({
        kind: 'delegated', state: 'revoked', grantId: 'prior-grant', requestHash: 'prior-hash',
        controlOpenId: 'ou_old', controlUnionId: 'on_old', runScopes: ['bytedcli'],
        sourceMessageId: 'om_old', sourceSessionId: 'old-session', targetTurnId: 'old-turn',
        targetGeneration: 7, selfManage: withControlColumns,
        ...(withControlColumns ? { credentialOpenId: 'ou_credential' } : {}),
      });
      const turn = { turnId: 'om_1', targetGeneration: 1, sourceSessionId: 's1', sourceMessageId: 'om_1' };
      expect(migrated.createDirectWithReplay(task(), turn)).toMatchObject({ replay: false });
      expect(migrated.createDirectWithReplay(task('deadbeef'), turn)).toMatchObject({ replay: false });
      expect(migrated.createDirectWithReplay(task(), turn)).toMatchObject({ replay: true });
      const records = migrated.listRecords(APP);
      migrated.close(); migrated = undefined;
      migrated = ScheduleAuthorityStore.open(legacyDir);
      expect(migrated.listRecords(APP)).toEqual(records);
      expect(migrated.createDirectWithReplay(task(), turn)).toMatchObject({ replay: true });
      migrated.close(); migrated = undefined;

      const verified = new DatabaseSync(path);
      const schema = verified.prepare(`
        SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_authority_tasks'
      `).get() as { sql: string };
      const rows = verified.prepare('SELECT * FROM schedule_authority_tasks').all();
      verified.close();
      for (const row of originalRows) {
        // root_repair_provenance is added with DEFAULT 'authority'; the startup
        // migration reclassifies pre-existing kind='legacy' rows to 'json-import'.
        const expectedProvenance = (row as { kind?: string }).kind === 'legacy'
          ? 'json-import'
          : 'authority';
        expect(rows).toContainEqual({
          credential_open_id: null,
          self_manage: 0,
          root_repair_provenance: expectedProvenance,
          ...row,
        });
      }
      expect(schema.sql).toMatch(/PRIMARY KEY\s*\(app_id, task_id\)/i);
      expect(schema.sql).toMatch(/UNIQUE\s*\(grant_id, request_hash\)/i);
      expect(schema.sql).not.toMatch(/UNIQUE\s*\(grant_id\s*\)/i);
    } finally {
      migrated?.close();
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('locks schema inspection so a parallel opener cannot race additive migrations', () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'schedule-authority-parallel-'));
    const path = scheduleAuthorityDbPath(legacyDir);
    const competing = createLegacyAuthorityDb(path);
    competing.exec('PRAGMA busy_timeout=0;');
    const openDatabase = sqliteCompat.openDatabaseSyncOrThrow;
    let inspected = false;
    const opener = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
      const db = openDatabase(...args);
      return {
        exec: sql => db.exec(sql),
        close: () => db.close(),
        prepare: sql => {
          const statement = db.prepare(sql);
          if (sql !== 'PRAGMA table_info(schedule_authority_tasks)') return statement;
          return {
            get: (...params) => statement.get(...params),
            run: (...params) => statement.run(...params),
            all: (...params) => {
              const columns = statement.all(...params);
              inspected = true;
              // A deterministic second connection probes the exact stale-read
              // window that let two openers both ADD credential_open_id.
              try {
                expect(() => competing.exec('BEGIN IMMEDIATE;')).toThrow(/locked|busy/i);
              } finally {
                try { competing.exec('ROLLBACK;'); } catch { /* no lock was acquired */ }
              }
              return columns;
            },
          };
        },
      };
    });
    try {
      const first = ScheduleAuthorityStore.open(legacyDir);
      first.close();
      expect(inspected).toBe(true);
      opener.mockRestore();
      // Once the first opener commits, another opener sees the complete schema.
      const second = ScheduleAuthorityStore.open(legacyDir);
      second.close();
      expect(competing.prepare('PRAGMA table_info(schedule_authority_tasks)').all())
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'credential_open_id' }),
          expect.objectContaining({ name: 'self_manage' }),
        ]));
    } finally {
      opener.mockRestore();
      competing.close();
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('rolls back the entire schema upgrade and closes the handle if table replacement fails', () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'schedule-authority-rollback-'));
    const path = scheduleAuthorityDbPath(legacyDir);
    const legacyDb = createLegacyAuthorityDb(path);
    const preserved = task('rollback1');
    legacyDb.prepare(`
      INSERT INTO schedule_authority_tasks
        (schema_version, app_id, task_id, kind, state, task_json, canonical_hash, created_at, updated_at)
      VALUES (1, ?, ?, 'legacy', 'active', ?, ?, ?, ?)
    `).run(APP, preserved.id, JSON.stringify(preserved), computeInputHash(canonicalScheduleInput(preserved)),
      preserved.createdAt, preserved.createdAt);
    const originalSchema = legacyDb.prepare('SELECT name, sql FROM sqlite_master').all();
    const originalRows = legacyDb.prepare('SELECT * FROM schedule_authority_tasks').all();
    legacyDb.close();
    const openDatabase = sqliteCompat.openDatabaseSyncOrThrow;
    let closed = false;
    const opener = vi.spyOn(sqliteCompat, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
      const db = openDatabase(...args);
      return {
        prepare: sql => db.prepare(sql),
        close: () => { db.close(); closed = true; },
        exec: sql => {
          if (sql.startsWith('ALTER TABLE schedule_authority_tasks_grant_v2 RENAME')) {
            throw new Error('simulated migration crash');
          }
          db.exec(sql);
        },
      };
    });
    try {
      expect(() => ScheduleAuthorityStore.open(legacyDir)).toThrow('simulated migration crash');
      expect(closed).toBe(true);
      const verified = new DatabaseSync(path);
      try {
        expect(verified.prepare('SELECT name, sql FROM sqlite_master').all()).toEqual(originalSchema);
        expect(verified.prepare('SELECT * FROM schedule_authority_tasks').all()).toEqual(originalRows);
      } finally { verified.close(); }
      opener.mockRestore();
      const retried = ScheduleAuthorityStore.open(legacyDir);
      expect(retried.getRecord(APP, preserved.id)?.task).toEqual(preserved);
      retried.close();
    } finally {
      opener.mockRestore();
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('keeps pause, completion and revocation in protected state', () => {
    store.initializeApp(APP, []);
    store.createDirect(task());
    store.updateTask(APP, 'a1b2c3d4', current => ({
      ...current, enabled: false, disabledReason: 'manual', nextRunAt: undefined,
    }));
    expect(store.getRecord(APP, 'a1b2c3d4')).toMatchObject({ state: 'paused', task: { enabled: false } });
    expect(store.revoke(APP, 'a1b2c3d4')).toBe(true);
    expect(store.listTasks(APP)).toEqual([]);
    // Re-running migration after a rollback/copy does not resurrect the id.
    store.initializeApp(APP, [task()]);
    expect(store.getRecord(APP, 'a1b2c3d4')?.state).toBe('revoked');
  });

  it('rolls back every authority row when a crash lands before commit', () => {
    store.initializeApp(APP, []);
    const turn = {
      turnId: 'om_1',
      targetGeneration: 1,
      sourceSessionId: 's1',
      sourceMessageId: 'om_1',
      installationKey: 'inst-1',
      tenantKey: 'tenant-1',
      spaceKey: 'default:inst-1:cli_target:oc_chat',
      managementScope: 'chat' as const,
      fixedRootMessageId: null,
    };
    __setScheduleAuthorityBeforeCommitTestHook(() => { throw new Error('simulated crash'); });
    expect(() => store.createDirectWithReplay(task(), turn)).toThrow('simulated crash');
    expect(store.getRecord(APP, 'a1b2c3d4')).toBeUndefined();
    expect(store.getScopeBinding(APP, 'a1b2c3d4')).toBeUndefined();
    expect(store.listMutationAudit(APP, 'a1b2c3d4')).toEqual([]);
    __setScheduleAuthorityBeforeCommitTestHook(undefined);
    expect(store.createDirectWithReplay(task(), turn)).toMatchObject({ replay: false });
  });
});
