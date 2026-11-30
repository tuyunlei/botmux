/**
 * The event journal is a SQLite file. Its daemon is the single writer, but a
 * rollback build, a leftover process or an operator's reader can still open
 * it at the same time. Without WAL and a busy timeout any such overlap made a
 * write fail at once with SQLITE_BUSY, which the host turned into a silent
 * coverage gap (two `journal_unavailable` gaps and a lost `botmux send`
 * receipt were seen in a live deployment). These tests open the same file from
 * several processes and require every write to land.
 */
import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { EventJournal } from '../src/core/plugins/events/journal.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { dueEventHeads } from './helpers/plugin-events.js';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function journalPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-journal-contention-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'events.sqlite');
}

const WRITERS = 4;
const EVENTS_PER_WRITER = 120;

function writer(path: string, index: number): Promise<{ code: number | null; stderr: string }> {
  const child = spawnTsEvalWithRepoImports(`
    import { EventJournal } from './src/core/plugins/events/journal.js';
    const journal = new EventJournal(process.env.JOURNAL_PATH);
    const writer = process.env.JOURNAL_WRITER;
    for (let i = 0; i < Number(process.env.JOURNAL_COUNT); i++) {
      journal.append({
        schemaVersion: 1, id: writer + '-' + i, source: { kind: 'host', appId: 'cli_fixture' },
        scope: { kind: 'chat', id: 'oc_fixture' }, kind: 'delivery.confirmed',
        providerType: 'host.delivery.confirmed_v1', partition: 'lane-' + writer,
        receivedAt: Date.now(), provenance: 'live', data: { i },
      }, ['fixture-plugin']);
    }
    journal.close();
  `, {
    cwd: process.cwd(),
    env: { ...process.env, JOURNAL_PATH: path, JOURNAL_WRITER: String(index), JOURNAL_COUNT: String(EVENTS_PER_WRITER) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', data => { stderr += String(data); });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve({ code, stderr }));
  });
}

it('opens the journal in WAL mode with a busy timeout', () => {
  const path = journalPath();
  new EventJournal(path).close();
  const db = openDatabaseSyncOrThrow(path);
  try {
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  } finally { db.close(); }
});

it('keeps every write when several processes append while the owner prunes and delivers', async () => {
  const path = journalPath();
  const owner = new EventJournal(path);
  cleanup.push(() => owner.close());
  let running = true;
  const children = Promise.all(Array.from({ length: WRITERS }, (_, index) => writer(path, index)))
    .finally(() => { running = false; });
  // The owner keeps its own write traffic going: the 1 s retention sweep and
  // cursor writes, exactly what the daemon does while receipts arrive.
  let ownerWrites = 0;
  while (running) {
    owner.prune(Date.now());
    for (const head of dueEventHeads(owner, Date.now(), 8)) owner.advance(head);
    ownerWrites++;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  const results = await children;
  expect(results.map(result => result.code)).toEqual(Array(WRITERS).fill(0));
  expect(results.map(result => result.stderr).join('')).not.toMatch(/SQLITE_BUSY|database is locked/);
  expect(ownerWrites).toBeGreaterThan(0);

  const delivered = new Map<string, number[]>();
  for (let heads; (heads = dueEventHeads(owner, Date.now(), 64)).length;) {
    for (const head of heads) {
      const lane = delivered.get(head.event.partition) ?? [];
      lane.push((head.event.data as { i: number }).i);
      delivered.set(head.event.partition, lane);
      owner.advance(head);
    }
  }
  const counted = openDatabaseSyncOrThrow(path);
  try {
    expect(counted.prepare('SELECT count(*) AS count FROM events').get())
      .toEqual({ count: WRITERS * EVENTS_PER_WRITER });
  } finally { counted.close(); }
  // Whatever the owner had not delivered during the run arrives afterwards,
  // still in per-lane order.
  for (const lane of delivered.values()) expect(lane).toEqual([...lane].sort((a, b) => a - b));
}, 60_000);
