import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { readSendFailures, settleSendFailures } from '../src/services/send-failure-ledger.js';
import { retryRecordedSend } from '../src/services/send-failure-retry.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';

// Drives the real `botmux send` against the capture fixture: a message POST
// can be made to fail with a connection reset before or after Feishu accepts
// it, and a uuid store stands in for Feishu's cross-process deduplication.

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));

function createFixture(bot: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'botmux-send-failure-cli-'));
  const dataDir = join(root, 'data');
  const sessionId = 'sid_send_failure';
  const turnId = 'om_turn_send_failure';
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  const marker = join(dataDir, '.botmux-cli-pids', String(process.pid));
  const writeMarker = () => writeFileSync(marker, JSON.stringify({ sessionId, turnId }));
  writeMarker();
  writeFileSync(join(root, 'bots.json'), JSON.stringify([{
    larkAppId: 'cli_test', larkAppSecret: 'test-secret', cliId: 'codex', replyCardMode: 'legacy', ...bot,
  }]));
  // The worker's host relay child is authenticated by its parent pid: this
  // test process plays the worker.
  seedPersistedSessionRows(dataDir, 'cli_test', { [sessionId]: {
    sessionId, status: 'active', cliId: 'codex', larkAppId: 'cli_test', pid: process.pid,
    chatId: 'oc_test', rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
  } });
  const faults = join(root, 'faults.json');
  const uuids = join(root, 'uuids.json');
  writeFileSync(faults, '[]');
  const env = {
    PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
    BOTS_CONFIG: join(root, 'bots.json'), BOTMUX_LARK_APP_ID: 'cli_test',
    BOTMUX_TEST_MESSAGE_FAULTS: faults, BOTMUX_TEST_UUID_STORE: uuids,
    BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '0',
    ...extraEnv,
  };
  const key = { larkAppId: 'cli_test', sessionId, turnId };
  const lines = (stdout: string, prefix: string) => stdout.split('\n')
    .filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)));
  const send = (args: string[], options: { faults?: string[]; input?: string } = {}) => {
    writeFileSync(faults, JSON.stringify(options.faults ?? []));
    writeMarker();
    const result = spawnSyncTsScript(fixture, ['send', '--no-mention', ...args], {
      cwd: repo,
      env: { ...env, BOTMUX_SESSION_ID: sessionId, BOTMUX_TURN_ID: turnId },
      encoding: 'utf8', timeout: 30_000,
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
    const stdout = String(result.stdout);
    return { result, stdout, stderr: String(result.stderr),
      posts: lines(stdout, 'CAPTURE_REPLY='), dedupes: lines(stdout, 'CAPTURE_DEDUPED='), failed: lines(stdout, 'CAPTURE_FAULT=') };
  };
  // What the worker does when the turn ends.
  const settle = async (retryFaults: string[] = [], retryEnv: Record<string, string> = {}) => {
    writeFileSync(faults, JSON.stringify(retryFaults));
    // The worker is no CLI pane: its retry child finds no turn marker among
    // its ancestors and is authenticated only as the worker's host relay.
    rmSync(marker, { force: true });
    const { command, prefixArgs } = tsRunnerPrefix();
    const undelivered = await settleSendFailures({
      dataDir, key, mode: 'retry', hostRetryAllowed: true,
      retry: entry => retryRecordedSend(entry, {
        sessionId, turnId, env: { ...env, ...retryEnv },
        invocation: { command, args: [...prefixArgs, fixture] },
        timeoutMs: 30_000,
      }),
    });
    return { undelivered, file: readSendFailures(dataDir, key)! };
  };
  const storedUuids = (): Record<string, string> => existsSync(uuids) ? JSON.parse(readFileSync(uuids, 'utf8')) : {};
  return { root, dataDir, key, send, settle, storedUuids };
}

describe('botmux send failure recovery', () => {
  it('records a reset send and retries it with the same uuid, so a message that landed is not posted again', async () => {
    const f = createFixture();
    try {
      const first = f.send(['--response-kind', 'progress', '进度：第一步完成'], { faults: ['landed-reset'] });
      expect(first.result.status).toBe(1);
      expect(first.posts).toHaveLength(1);
      expect(first.stderr).toContain('未确认送达');
      const uuid = first.posts[0].body.uuid as string;
      expect(uuid).toMatch(/^bsr_[a-f0-9]{40}$/);
      const recorded = readSendFailures(f.dataDir, f.key)!.entries;
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ outcome: 'unknown', state: 'pending', chatId: 'oc_test', responseKind: 'progress' });
      expect(recorded[0]!.preview).toContain('第一步完成');

      const { undelivered, file } = await f.settle();
      expect(undelivered).toEqual([]);
      expect(file.entries[0]).toMatchObject({ state: 'retried_delivered',
        settlement: { retried: true, outcome: 'delivered', messageId: f.storedUuids()[uuid] } });
      // Exactly one message exists for that uuid: the retry was deduplicated.
      expect(Object.keys(f.storedUuids())).toEqual([uuid]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('delivers on retry a send that never reached the provider, with the uuid of the first attempt', async () => {
    const f = createFixture();
    try {
      const first = f.send(['--response-kind', 'progress', '进度：第二步'], { faults: ['reset'] });
      expect(first.result.status).toBe(1);
      expect(first.posts).toHaveLength(0);
      const uuid = first.failed[0].uuid as string;
      const { undelivered, file } = await f.settle();
      expect(undelivered).toEqual([]);
      expect(file.entries[0]!.state).toBe('retried_delivered');
      expect(Object.keys(f.storedUuids())).toEqual([uuid]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('replays a stdin body and a final, and the final keeps its turn fence', async () => {
    const f = createFixture();
    try {
      const body = '最终结论：\n- 第一点\n- 第二点\n';
      const first = f.send(['--response-kind', 'final'], { faults: ['reset'], input: body });
      expect(first.result.status).toBe(1);
      expect(readSendFailures(f.dataDir, f.key)!.entries[0]).toMatchObject({ responseKind: 'final', replay: { stdin: body } });
      const { undelivered } = await f.settle();
      expect(undelivered).toEqual([]);
      const posted = Object.values(f.storedUuids());
      expect(posted).toHaveLength(1);
      const record = new TurnSendLedger(f.dataDir).read(f.key);
      expect(record?.final?.messageId).toBe(posted[0]);
      // The agent re-running the same final afterwards gets the same message back.
      const again = f.send(['--response-kind', 'final'], { input: body });
      expect(again.result.status, again.stderr).toBe(0);
      expect(again.posts).toHaveLength(0);
      expect(JSON.parse(again.stdout.trim().split('\n').at(-1)!)).toMatchObject({ messageId: posted[0], replayed: true });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('reports a send whose retry fails too, and posts nothing extra', async () => {
    const f = createFixture();
    try {
      f.send(['--response-kind', 'progress', '进度：第三步'], { faults: ['reset'] });
      const { undelivered, file } = await f.settle(['reset']);
      expect(undelivered).toHaveLength(1);
      expect(file.entries[0]).toMatchObject({ state: 'undelivered', settlement: { retried: true, outcome: 'unknown' } });
      expect(f.storedUuids()).toEqual({});
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('treats a later delivered send to the same chat as the agent handling the failure', async () => {
    const f = createFixture();
    try {
      f.send(['--response-kind', 'progress', '进度：第四步'], { faults: ['reset'] });
      const later = f.send(['--response-kind', 'progress', '进度：第四步（重发）']);
      expect(later.result.status, later.stderr).toBe(0);
      const file = readSendFailures(f.dataDir, f.key)!;
      expect(file.entries[0]!.state).toBe('superseded');
      const { undelivered } = await f.settle();
      expect(undelivered).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('lets the agent retry now with the same request id without a duplicate', () => {
    const f = createFixture();
    try {
      const first = f.send(['--response-kind', 'progress', '进度：第五步'], { faults: ['landed-reset'] });
      const requestId = readSendFailures(f.dataDir, f.key)!.entries[0]!.requestId;
      expect(first.stderr).toContain(`BOTMUX_SEND_REQUEST_ID=${requestId}`);
      const result = spawnSyncTsScript(fixture, ['send', '--no-mention', '--response-kind', 'progress', '进度：第五步'], {
        cwd: repo, encoding: 'utf8', timeout: 30_000,
        env: { PATH: process.env.PATH, HOME: f.root, SESSION_DATA_DIR: f.dataDir, BOTS_CONFIG: join(f.root, 'bots.json'),
          BOTMUX_LARK_APP_ID: 'cli_test', BOTMUX_SESSION_ID: f.key.sessionId, BOTMUX_TURN_ID: f.key.turnId,
          BOTMUX_TEST_MESSAGE_FAULTS: join(f.root, 'faults.json'), BOTMUX_TEST_UUID_STORE: join(f.root, 'uuids.json'),
          BOTMUX_SEND_REQUEST_ID: requestId },
      });
      expect(result.status, String(result.stderr)).toBe(0);
      expect(String(result.stdout)).toContain('CAPTURE_DEDUPED=');
      expect(String(result.stdout)).not.toContain('CAPTURE_REPLY=');
      expect(readSendFailures(f.dataDir, f.key)!.entries[0]!.state).toBe('retried_delivered');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('does not record a refusal that never reached the provider', () => {
    const f = createFixture();
    try {
      expect(f.send(['--response-kind', 'final', '结论']).result.status).toBe(0);
      const refused = f.send(['--response-kind', 'progress', '晚到的进度']);
      expect(refused.result.status).not.toBe(0);
      expect(refused.posts).toHaveLength(0);
      expect(readSendFailures(f.dataDir, f.key)).toBeUndefined();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);

  it('records a topic check that failed on the network, and not a withdrawn topic', async () => {
    const f = createFixture({ topicUnavailablePolicy: 'stop' }, { BOTMUX_TEST_TOPIC_STATES: JSON.stringify({ om_root: 'reset' }) });
    try {
      const first = f.send(['--response-kind', 'progress', '进度：话题查询断了']);
      expect(first.result.status).not.toBe(0);
      expect(first.stderr).toContain('TOPIC_SEND_CHECK_FAILED');
      expect(first.posts).toHaveLength(0);
      expect(readSendFailures(f.dataDir, f.key)!.entries[0]).toMatchObject({ outcome: 'unknown', state: 'pending' });
      const { undelivered, file } = await f.settle([], { BOTMUX_TEST_TOPIC_STATES: JSON.stringify({ om_root: 'live' }) });
      expect(undelivered).toEqual([]);
      expect(file.entries[0]!.state).toBe('retried_delivered');
      expect(Object.keys(f.storedUuids())).toHaveLength(1);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
    const withdrawn = createFixture({ topicUnavailablePolicy: 'stop' }, { BOTMUX_TEST_TOPIC_STATES: JSON.stringify({ om_root: 'withdrawn' }) });
    try {
      const refused = withdrawn.send(['--response-kind', 'progress', '进度']);
      expect(refused.stderr).toContain('TOPIC_SEND_BLOCKED');
      expect(readSendFailures(withdrawn.dataDir, withdrawn.key)).toBeUndefined();
    } finally { rmSync(withdrawn.root, { recursive: true, force: true }); }
  }, 60_000);

  it('records nothing when the bot turns recovery off', () => {
    const f = createFixture({ sendFailureRecovery: 'off' });
    try {
      const first = f.send(['--response-kind', 'progress', '进度'], { faults: ['reset'] });
      expect(first.result.status).toBe(1);
      expect(first.stderr).not.toContain('未确认送达');
      expect(readSendFailures(f.dataDir, f.key)).toBeUndefined();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000);
});
