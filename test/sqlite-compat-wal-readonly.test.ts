import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

function hasSystemSqlite3(): boolean {
  try {
    execFileSync('sqlite3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function runNativeBun(body: string): void {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'sqlite-bun-wal-ro-')));
  const source = `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { Database } from 'bun:sqlite';
    import { openDatabaseSync, openDatabaseSyncNow, openDatabaseSyncOrThrow } from ${JSON.stringify(join(process.cwd(), 'src/services/sqlite-compat.ts'))};
    import { LarkTurnRecall } from ${JSON.stringify(join(process.cwd(), 'src/services/lark-turn-recall.ts'))};
    import { openTopicIndex, topicIndexPath } from ${JSON.stringify(join(process.cwd(), 'src/services/topic-search/index-store.ts'))};

    assert.equal(typeof Bun, 'object');
    const directory = ${JSON.stringify(directory)};
    function stripWalSidecarsWithSystemSqlite(dbPath) {
      execFileSync('sqlite3', [dbPath, 'SELECT count(*) FROM sqlite_master;']);
      assert.equal(existsSync(dbPath + '-wal'), false, 'expected system sqlite3 to remove -wal for ' + dbPath);
      assert.equal(existsSync(dbPath + '-shm'), false, 'expected system sqlite3 to remove -shm for ' + dbPath);
    }
    ${body}
  `;
  try {
    const child = spawnSyncBunTsEvalWithRepoImports(source, {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, HOME: directory, USERPROFILE: directory, SESSION_DATA_DIR: directory },
    });
    expect(child.error).toBeUndefined();
    expect(child.status, String(child.stderr)).toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe.skipIf(!['darwin', 'linux'].includes(process.platform) || !hasSystemSqlite3())(
  'Bun read-only open on WAL databases missing -wal/-shm sidecars',
  () => {
    it('reads WAL databases stripped by system sqlite3 across open APIs, LarkTurnRecall, and openTopicIndex while rejecting writes', () => {
      runNativeBun(`
        // 1. Direct WAL database: bun:sqlite write -> system sqlite3 removes -wal/-shm.
        const dbPath = join(directory, 'plain-wal.sqlite');
        {
          const writer = new Database(dbPath);
          writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items(val) VALUES ('alpha');");
          writer.close(true);
        }
        stripWalSidecarsWithSystemSqlite(dbPath);

        for (const open of [openDatabaseSyncOrThrow, openDatabaseSyncNow, openDatabaseSync]) {
          stripWalSidecarsWithSystemSqlite(dbPath);
          const db = await open(dbPath, { readOnly: true });
          assert.ok(db);
          try {
            assert.deepEqual(db.prepare('SELECT val FROM items').all(), [{ val: 'alpha' }]);
            assert.throws(
              () => db.prepare("INSERT INTO items(val) VALUES ('should-fail')").run(),
              /readonly|SQLITE_READONLY/i,
            );
            assert.deepEqual(db.prepare('SELECT val FROM items').all(), [{ val: 'alpha' }]);
          } finally {
            db.close();
          }
        }

        // 2. LarkTurnRecall.hasInput on WAL recall store after sidecars are removed.
        const dataDir = join(directory, 'botmux-data');
        const recall = new LarkTurnRecall(dataDir, 'cli_test_app');
        recall.stage({
          chatId: 'oc_test_chat',
          messageId: 'om_test_msg',
          sessionId: 'sess-wal-ro',
          turnId: 'om_test_turn',
        });
        const recallFile = join(
          dataDir,
          'lark-turn-recall',
          new Bun.CryptoHasher('sha256').update('cli_test_app').digest('hex') + '.sqlite',
        );
        stripWalSidecarsWithSystemSqlite(recallFile);
        assert.equal(recall.hasInput('sess-wal-ro', 'om_test_turn'), true);
        assert.equal(recall.hasInput('sess-wal-ro', 'om_other_turn'), false);

        // 3. openTopicIndex (both readOnly:true and writable self-heal path) after sidecars are removed.
        {
          const writableIndex = openTopicIndex(dataDir);
          writableIndex.close();
        }
        const indexPath = topicIndexPath(dataDir);
        stripWalSidecarsWithSystemSqlite(indexPath);
        {
          const roIndex = openTopicIndex(dataDir, { readOnly: true });
          try {
            assert.ok(roIndex.prepare('SELECT singleton FROM sync_meta').get());
            assert.throws(
              () => roIndex.prepare('UPDATE sync_meta SET last_skipped = 9 WHERE singleton = 1').run(),
              /readonly|SQLITE_READONLY/i,
            );
          } finally {
            roIndex.close();
          }
        }
        stripWalSidecarsWithSystemSqlite(indexPath);
        {
          const healedIndex = openTopicIndex(dataDir);
          try {
            assert.ok(healedIndex.prepare('SELECT singleton FROM sync_meta').get());
          } finally {
            healedIndex.close();
          }
        }
      `);
    }, 90_000);

    it('handles read-only files/directories safely and stays fail-closed for missing or corrupt files', () => {
      runNativeBun(`
        // 1. Missing file fails closed without creating an empty database file.
        const missing = join(directory, 'never-created.sqlite');
        assert.equal(openDatabaseSyncNow(missing, { readOnly: true }), null);
        assert.throws(() => openDatabaseSyncOrThrow(missing, { readOnly: true }));
        await assert.rejects(() => openDatabaseSync(missing, { readOnly: true }));
        assert.equal(existsSync(missing), false);

        // 2. Corrupt file stays fail-closed at first page-touching query without creating sidecars.
        const corrupt = join(directory, 'corrupt.sqlite');
        writeFileSync(corrupt, 'not a real sqlite file');
        {
          const db = openDatabaseSyncOrThrow(corrupt, { readOnly: true });
          try {
            assert.throws(() => db.prepare('SELECT 1 FROM sqlite_master').all(), /not a database|SQLITE_NOTADB/i);
          } finally {
            db.close();
          }
        }
        assert.equal(existsSync(corrupt + '-wal'), false);
        assert.equal(existsSync(corrupt + '-shm'), false);

        // 3. Read-only file in a writable directory without sidecars.
        const roFile = join(directory, 'ro-file.sqlite');
        {
          const writer = new Database(roFile);
          writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('ro-file-ok');");
          writer.close(true);
        }
        stripWalSidecarsWithSystemSqlite(roFile);
        chmodSync(roFile, 0o444);
        try {
          const db = openDatabaseSyncOrThrow(roFile, { readOnly: true });
          try {
            assert.deepEqual(db.prepare('SELECT x FROM t').all(), [{ x: 'ro-file-ok' }]);
            assert.throws(() => db.prepare("INSERT INTO t VALUES ('bad')").run(), /readonly|SQLITE_READONLY/i);
          } finally {
            db.close();
          }
        } finally {
          chmodSync(roFile, 0o644);
        }

        // 4. Read-only directory (0o555) with special URI characters in filename, without sidecars -> immutable fallback.
        const roDir = join(directory, 'ro-dir');
        mkdirSync(roDir);
        const roDirDb = join(roDir, 'wal #?%.sqlite');
        {
          const writer = new Database(roDirDb);
          writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('ro-dir-ok');");
          writer.close(true);
        }
        stripWalSidecarsWithSystemSqlite(roDirDb);
        chmodSync(roDirDb, 0o444);
        chmodSync(roDir, 0o555);
        try {
          const db = openDatabaseSyncOrThrow(roDirDb, { readOnly: true });
          try {
            assert.deepEqual(db.prepare('SELECT x FROM t').all(), [{ x: 'ro-dir-ok' }]);
            assert.throws(() => db.prepare("INSERT INTO t VALUES ('bad')").run(), /readonly|SQLITE_READONLY/i);
          } finally {
            db.close();
          }
        } finally {
          chmodSync(roDir, 0o755);
          chmodSync(roDirDb, 0o644);
        }

        // 5. Read-only directory WITH both -wal and -shm present preserves WAL frames (does not bypass via immutable).
        {
          const writer = new Database(roDirDb);
          writer.prepare("INSERT INTO t VALUES ('in-wal-frame')").run();
          // Keep the writer from checkpointing and removing the sidecars on Linux.
          const readerPin = new Database(roDirDb, { readonly: true });
          readerPin.exec('BEGIN');
          readerPin.prepare('SELECT count(*) FROM t').get();
          writer.close(true);
          readerPin.exec('ROLLBACK');
          readerPin.close(true);
        }
        assert.equal(existsSync(roDirDb + '-wal'), true);
        assert.equal(existsSync(roDirDb + '-shm'), true);
        chmodSync(roDirDb, 0o444);
        chmodSync(roDirDb + '-wal', 0o444);
        chmodSync(roDirDb + '-shm', 0o444);
        chmodSync(roDir, 0o555);
        try {
          const db = openDatabaseSyncOrThrow(roDirDb, { readOnly: true });
          try {
            assert.deepEqual(
              db.prepare('SELECT x FROM t ORDER BY x').all(),
              [{ x: 'in-wal-frame' }, { x: 'ro-dir-ok' }],
            );
          } finally {
            db.close();
          }
        } finally {
          chmodSync(roDir, 0o755);
          chmodSync(roDirDb, 0o644);
          chmodSync(roDirDb + '-wal', 0o644);
          chmodSync(roDirDb + '-shm', 0o644);
        }

        // 6. Healthy WAL database with uncheckpointed WAL frames + both sidecars:
        //    read-only open -> SELECT -> close must NOT checkpoint or mutate main bytes / mtime / -wal size.
        const healthyWal = join(directory, 'healthy-uncheckpointed.sqlite');
        {
          const writer = new Database(healthyWal);
          writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT);');
          const insert = writer.prepare('INSERT INTO t(body) VALUES (?)');
          for (let i = 0; i < 16; i++) insert.run('row-' + i + '-' + 'x'.repeat(256));
          // Keep an uncheckpointed WAL file with both sidecars intact by closing via another connection or leaving WAL frames.
          const readerPin = new Database(healthyWal, { readonly: true });
          readerPin.exec('BEGIN');
          readerPin.prepare('SELECT count(*) FROM t').get();
          writer.close(true);
          readerPin.exec('ROLLBACK');
          readerPin.close(true);
        }
        assert.equal(existsSync(healthyWal + '-wal'), true);
        assert.equal(existsSync(healthyWal + '-shm'), true);
        const walBefore = statSync(healthyWal + '-wal').size;
        assert.ok(walBefore > 0, 'expected non-empty uncheckpointed -wal before read-only probe');
        const mainBytesBefore = readFileSync(healthyWal);
        const mainMtimeBefore = statSync(healthyWal).mtimeMs;
        await new Promise(resolve => setTimeout(resolve, 25));
        {
          const ro = openDatabaseSyncOrThrow(healthyWal, { readOnly: true });
          try {
            const countRow = ro.prepare('SELECT count(*) AS n FROM t').get();
            assert.deepEqual(countRow, { n: 16 });
            assert.throws(() => ro.prepare("INSERT INTO t(body) VALUES ('forbidden')").run(), /readonly|SQLITE_READONLY/i);
          } finally {
            ro.close();
          }
        }
        assert.equal(Buffer.compare(readFileSync(healthyWal), mainBytesBefore), 0, 'read-only close must not modify main db bytes');
        assert.equal(statSync(healthyWal).mtimeMs, mainMtimeBefore, 'read-only close must not modify main db mtime');
        assert.equal(statSync(healthyWal + '-wal').size, walBefore, 'read-only close must not checkpoint/truncate -wal');

        // Also when only -shm is missing (non-empty -wal present in writable dir), native readonly must not checkpoint on close.
        unlinkSync(healthyWal + '-shm');
        const mainBytesBeforeNoShm = readFileSync(healthyWal);
        const mainMtimeBeforeNoShm = statSync(healthyWal).mtimeMs;
        await new Promise(resolve => setTimeout(resolve, 25));
        {
          const ro = openDatabaseSyncOrThrow(healthyWal, { readOnly: true });
          try {
            assert.deepEqual(ro.prepare('SELECT count(*) AS n FROM t').get(), { n: 16 });
          } finally {
            ro.close();
          }
        }
        assert.equal(Buffer.compare(readFileSync(healthyWal), mainBytesBeforeNoShm), 0);
        assert.equal(statSync(healthyWal).mtimeMs, mainMtimeBeforeNoShm);
        assert.equal(statSync(healthyWal + '-wal').size, walBefore);

        // 7. Symlink in writable dir pointing to a read-only dir (0o555) WAL DB without sidecars -> realpath detects ro dir and falls back to immutable.
        const roTargetDir = join(directory, 'ro-symlink-target');
        mkdirSync(roTargetDir);
        const roTargetDb = join(roTargetDir, 'target.sqlite');
        {
          const writer = new Database(roTargetDb);
          writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('via-symlink');");
          writer.close(true);
        }
        stripWalSidecarsWithSystemSqlite(roTargetDb);
        const linkPath = join(directory, 'link-to-ro.sqlite');
        symlinkSync(roTargetDb, linkPath);
        chmodSync(roTargetDb, 0o444);
        chmodSync(roTargetDir, 0o555);
        try {
          const db = openDatabaseSyncOrThrow(linkPath, { readOnly: true });
          try {
            assert.deepEqual(db.prepare('SELECT x FROM t').all(), [{ x: 'via-symlink' }]);
            assert.throws(() => db.prepare("INSERT INTO t VALUES ('bad')").run(), /readonly|SQLITE_READONLY/i);
          } finally {
            db.close();
          }
        } finally {
          chmodSync(roTargetDir, 0o755);
          chmodSync(roTargetDb, 0o644);
        }

        // 8. Read-only directory (0o555) with lone orphan -shm and missing -wal -> immutable fallback still succeeds.
        const roOrphanDir = join(directory, 'ro-orphan-shm');
        mkdirSync(roOrphanDir);
        const roOrphanDb = join(roOrphanDir, 'orphan.sqlite');
        {
          const writer = new Database(roOrphanDb);
          writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('orphan-shm-ok');");
          writer.close(true);
        }
        stripWalSidecarsWithSystemSqlite(roOrphanDb);
        writeFileSync(roOrphanDb + '-shm', Buffer.alloc(32768));
        chmodSync(roOrphanDb, 0o444);
        chmodSync(roOrphanDb + '-shm', 0o444);
        chmodSync(roOrphanDir, 0o555);
        try {
          const db = openDatabaseSyncOrThrow(roOrphanDb, { readOnly: true });
          try {
            assert.deepEqual(db.prepare('SELECT x FROM t').all(), [{ x: 'orphan-shm-ok' }]);
            assert.throws(() => db.prepare("INSERT INTO t VALUES ('bad')").run(), /readonly|SQLITE_READONLY/i);
          } finally {
            db.close();
          }
        } finally {
          chmodSync(roOrphanDir, 0o755);
          chmodSync(roOrphanDb, 0o644);
          chmodSync(roOrphanDb + '-shm', 0o644);
        }
      `);
    }, 90_000);
  },
);
