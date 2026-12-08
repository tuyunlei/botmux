/**
 * Claude Code's account-owner chooser (TEMPORARY, fork-only) against a REAL
 * worker (tmux backend + claude-code adapter + ready gate + flushPending) and a
 * fake Claude that draws the live 2.1.334 captures in
 * test/fixtures/claude-account-owner and behaves as observed on the real
 * binary: the list wraps, Enter on Exit / Change login ends or changes the
 * login, and the copy moves Claude to a new session id (pid-state record).
 *
 *  - startup: a resumed conversation shows the chooser before the composer
 *    while SessionStart has already fired. Not one byte of the first prompt
 *    may reach the dialog; BotMux answers Copy → Continue with arrow keys and
 *    Enter only, follows the new session id, then submits the prompt once.
 *  - running: a message submitted to a running session is queued by Claude
 *    (an `enqueue` line without content) and opens the chooser; after the copy
 *    Claude runs the queued message in the new session. BotMux must not type
 *    it a second time.
 *  - steering: after the same copy, the exact native receipt settles the
 *    already-attempted steer and releases the next queued prompt.
 *
 * The fake draws "Copied to …" wrapped over two lines, as in the 12-04 replay
 * of a narrow pane. Two more cases draw no copied line at all (the 12-05
 * shape): the run times out and releases the held prompt once, as before; it
 * posts its notice only when Claude did not report a fork (SessionStart
 * source=fork, sent here the way the daemon forwards the hook) that moved the
 * CLI to a new session.
 */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { killPrivateTmuxServer } from '../scripts/test-process-reaper.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { createBracketedPasteDecoder } from './helpers/bracketed-paste-collector.js';

const tmuxAvailable = probeTmuxFunctional().ok;

interface FakeEvent { t: number; kind: 'screen' | 'dialog-key' | 'dialog-text' | 'submit' | 'queued' | 'copied' | 'exit' | 'login'; text?: string; screen?: string }

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.334 (Claude Code)'); process.exit(0); }
const cfg = JSON.parse(fs.readFileSync(__CONFIG__, 'utf8'));
const ev = o => fs.appendFileSync(cfg.events, JSON.stringify({ t: Date.now(), ...o }) + '\\n');
const fixture = name => fs.readFileSync(path.join(cfg.fixtures, name), 'utf8').replace(/\\s+$/, '');
const ts = () => new Date().toISOString();
const line = o => JSON.stringify(o) + '\\n';
fs.writeFileSync(cfg.pidFile, String(process.pid));
const pidState = sid => {
  fs.mkdirSync(path.join(cfg.claudeDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(cfg.claudeDir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: sid, cwd: cfg.cwd, kind: 'interactive' }));
};
fs.mkdirSync(path.dirname(cfg.oldTranscript), { recursive: true });
fs.writeFileSync(cfg.oldTranscript,
  line({ type: 'user', timestamp: '2026-12-01T00:00:00.000Z', message: { role: 'user', content: 'earlier question' } })
  + line({ type: 'assistant', timestamp: '2026-12-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] } }));
pidState(cfg.oldSession);
process.stdin.setRawMode(true);
let screen = cfg.mode === 'startup' ? 'chooser' : 'composer';
let focus = 0;
let composer = '';
let copied = false;
let queued = '';
let opened = false;
let transcript = cfg.oldTranscript;
const rule = '─'.repeat(48);
const show = text => process.stdout.write('\\x1b[2J\\x1b[H' + text.split('\\n').join('\\r\\n'));
const render = () => {
  ev({ kind: 'screen', screen: screen + (screen === 'composer' ? '' : ':' + focus) });
  if (screen === 'chooser') return show(fixture(['chooser-exit-focused.ansi', 'chooser-change-login-focused.ansi', 'chooser-copy-focused.ansi'][focus]));
  if (screen === 'confirm') return show(fixture(focus === 0 ? 'confirm-continue-focused.ansi' : 'confirm-go-back-focused.ansi'));
  if (screen === 'gone') return show('$ ');
  show(' Fake Claude Code\\n\\n' + (copied && cfg.copiedLine ? '⏺ Copied to new@example.com.\\n  The original stays with old@example.com.\\n\\n' : '') + rule + '\\n❯ ' + composer + '\\n' + rule + '\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\\n');
};
const finishCopy = () => {
  copied = true;
  transcript = cfg.newTranscript;
  fs.mkdirSync(path.dirname(cfg.newTranscript), { recursive: true });
  let body = fs.readFileSync(cfg.oldTranscript, 'utf8').split('\\n').filter(l => l && !l.includes('queue-operation')).join('\\n') + '\\n';
  if (queued) {
    if (cfg.mode === 'steering') body += line({ type: 'system', subtype: 'turn_duration', timestamp: ts(), durationMs: 10 });
    body += line({ type: 'queue-operation', operation: 'dequeue', timestamp: ts() });
    body += line({ type: 'user', timestamp: ts(), uuid: require('node:crypto').randomUUID(), message: { role: 'user', content: queued } });
    if (cfg.mode === 'steering') body += line({ type: 'system', subtype: 'turn_duration', timestamp: ts(), durationMs: 10 });
  }
  fs.writeFileSync(cfg.newTranscript, body);
  pidState(cfg.newSession);
  ev({ kind: 'copied', text: queued });
  if (queued) ev({ kind: 'submit', text: queued });
  queued = '';
  screen = 'composer';
  render();
};
const key = s => s === '\\x1b[B' || s === '\\x1bOB' ? 'down' : s === '\\x1b[A' || s === '\\x1bOA' ? 'up' : s === '\\r' ? 'enter' : null;
const onData = buf => {
  const s = buf.toString('utf8');
  if (screen === 'chooser' || screen === 'confirm') {
    const k = key(s);
    if (!k) { ev({ kind: 'dialog-text', text: s }); return; }
    ev({ kind: 'dialog-key', text: k });
    if (screen === 'chooser') {
      if (k === 'down') focus = (focus + 1) % 3;
      if (k === 'up') focus = (focus + 2) % 3;
      if (k === 'enter') {
        if (focus === 0) { ev({ kind: 'exit' }); screen = 'gone'; }
        else if (focus === 1) { ev({ kind: 'login' }); screen = 'gone'; }
        else { screen = 'confirm'; focus = 1; }
      }
    } else {
      if (k === 'down' || k === 'up') focus = 1 - focus;
      if (k === 'enter') {
        if (focus === 1) { screen = 'chooser'; focus = 2; }
        else return finishCopy();
      }
    }
    return render();
  }
  if (screen !== 'composer') return;
  if (s === '\\r') {
    const text = composer;
    if (!text) return;
    composer = '';
    if (!copied) {
      if (cfg.mode === 'steering' && !opened) {
        opened = true;
        fs.appendFileSync(transcript, line({ type: 'user', timestamp: ts(), uuid: require('node:crypto').randomUUID(), message: { role: 'user', content: text } }));
        ev({ kind: 'submit', text });
        return render();
      }
      // The session belongs to the previous account: queue it, open the chooser.
      queued = text;
      fs.appendFileSync(transcript, line({ type: 'queue-operation', operation: 'enqueue', timestamp: ts() }));
      ev({ kind: 'queued', text });
      screen = 'chooser';
      focus = 0;
      return render();
    }
    ev({ kind: 'submit', text });
    fs.appendFileSync(transcript, line({ type: 'user', timestamp: ts(), message: { role: 'user', content: text } }));
    return render();
  }
  composer += s;
  render();
};
const decodeBracketedPaste = (${createBracketedPasteDecoder.toString()})(text => onData(Buffer.from(text)));
process.stdin.on('data', decodeBracketedPaste);
render();
setInterval(() => {}, 1000);
`;

/** `timeout`: no copied line on screen; the run times out, with or without Claude's fork signal. */
type TimeoutCase = { forkSignal: boolean };

async function runOwnerChooserCase(
  mode: 'startup' | 'running' | 'steering',
  backendType: 'tmux' | 'hc' = 'tmux',
  timeout?: TimeoutCase,
): Promise<void> {
  const sessionId = randomUUID();
  const newSession = randomUUID();
  const botmuxDir = join(homedir(), '.botmux');
  mkdirSync(botmuxDir, { recursive: true, mode: 0o700 });
  chmodSync(botmuxDir, 0o700);
  const root = mkdtempSync(join('/tmp', 'bmx-claude-owner-'));
  const dataDir = join(root, 'data');
  const workingDir = join(root, 'work');
  const claudeDir = join(root, 'claude-config');
  mkdirSync(dataDir);
  mkdirSync(workingDir);
  mkdirSync(claudeDir);
  const eventsFile = join(root, 'events.jsonl');
  const pidFile = join(root, 'cli-pid');
  const oldTranscript = claudeJsonlPathForSession(sessionId, workingDir, claudeDir);
  const newTranscript = claudeJsonlPathForSession(newSession, workingDir, claudeDir);
  const configFile = join(root, 'fake-claude.json');
  writeFileSync(configFile, JSON.stringify({
    events: eventsFile, pidFile, claudeDir, cwd: workingDir, mode, copiedLine: !timeout,
    oldSession: sessionId, newSession, oldTranscript, newTranscript,
    fixtures: resolve('test/fixtures/claude-account-owner'),
  }));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: sessionReadyHookCommand() }] }] },
  }));
  const fakeCli = join(root, 'claude');
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(fakeCli, FAKE_CLAUDE.replace('__CONFIG__', JSON.stringify(configFile)));
  chmodSync(fakeCli, 0o755);

  const prompt = 'owner-chooser-probe: first message';
  const queuedMessage = 'owner-chooser-probe: message sent while the session belongs to the old account';
  const followingMessage = 'owner-chooser-probe: message sent after the copy';
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const events = () => (existsSync(eventsFile) ? readJsonLines<FakeEvent>(eventsFile) : []);
  const context = () => `${logs.join('')}\n${JSON.stringify(messages.filter(m => m.type !== 'screen_update'))}\n${JSON.stringify(events().filter(e => e.kind !== 'screen'))}`;
  const waitFor = async (condition: () => boolean, timeoutMs: number, what: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() >= deadline || child?.exitCode != null) throw new Error(`timed out waiting for ${what}\n${context()}`);
      await new Promise(r => setTimeout(r, 100));
    }
  };
  const notices = () => messages.filter((m): m is Extract<WorkerToDaemon, { type: 'user_notify' }> => m.type === 'user_notify');
  const publishedIds = () => messages.flatMap(m => (m.type === 'cli_session_id' ? [m.cliSessionId] : []));
  try {
    const spawnOptions: SpawnOptions = {
      cwd: resolve('.'),
      env: privateTmuxEnv(root, {
        SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret',
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    };
    child = process.env.BOTMUX_TEST_WORKER_BINARY
      ? spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], spawnOptions)
      : spawnNodeTsScript(resolve('src/worker.ts'), [], spawnOptions);
    child.on('message', m => messages.push(m as WorkerToDaemon));
    child.stdout?.on('data', b => logs.push(b.toString()));
    child.stderr?.on('data', b => logs.push(b.toString()));
    child.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir, cliId: 'claude-code', cliPathOverride: fakeCli, cliConfigDir: claudeDir,
      backendType, prompt: mode === 'startup' ? prompt : '', turnId: 'om_test', larkAppId: 'app_test', larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitFor(() => events().some(e => e.kind === 'screen'), 60_000, 'the fake Claude to draw');
    // Real Claude runs its SessionStart hooks with the chooser up.
    child.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);

    if (mode !== 'startup') {
      await waitFor(() => logs.join('').includes('Claude is ready for input') || messages.some(m => m.type === 'prompt_ready' as never), 30_000, 'the composer to be ready');
      await new Promise(r => setTimeout(r, 1_000));
      if (mode === 'steering') {
        child.send({ type: 'message', content: prompt, turnId: 'om_opening' } satisfies DaemonToWorker);
        await waitFor(() => messages.some(m => m.type === 'native_input_consumed' && m.turnId === 'om_opening'),
          20_000, 'the native foreground to start');
      }
      child.send({ type: 'message', content: queuedMessage, turnId: 'om_second' } as DaemonToWorker);
      await waitFor(() => events().some(e => e.kind === 'queued'), 30_000, 'Claude to queue the message and open the chooser');
    }

    await waitFor(() => events().some(e => e.kind === 'copied'), 60_000, 'BotMux to copy the session');
    if (timeout) {
      if (timeout.forkSignal) child.send({ type: 'session_ready', source: 'fork' } satisfies DaemonToWorker);
      const expectedHeld = mode === 'startup' ? prompt : queuedMessage;
      await waitFor(() => logs.join('').includes('the dialog did not finish in time'), 70_000, 'the dialog timeout');
      await waitFor(() => events().some(e => e.kind === 'submit' && e.text === expectedHeld), 30_000, 'the held input after the timeout');
      await new Promise(r => setTimeout(r, 3_000));
      expect(events().filter(e => e.kind === 'dialog-key').map(e => e.text), context()).toEqual(['down', 'down', 'enter', 'up', 'enter']);
      expect(events().filter(e => e.kind === 'submit').map(e => e.text), context()).toEqual([expectedHeld]);
      if (timeout.forkSignal) expect(notices(), context()).toEqual([]);
      else expect(notices().map(n => n.message), context()).toEqual([expect.stringContaining('the dialog did not finish in time')]);
      return;
    }
    await waitFor(() => publishedIds().includes(newSession), 20_000, 'the new CLI session id to be published');
    const expected = mode === 'startup' ? prompt : queuedMessage;
    await waitFor(() => events().some(e => e.kind === 'submit' && e.text === expected), 60_000, 'the turn input to run in the copy');
    if (mode !== 'startup') {
      await waitFor(() => logs.join('').includes('input=ran_from_queue'), 30_000, 'the queued input to be confirmed');
    }
    if (mode === 'steering') {
      expect(logs.join(''), context()).toContain('CLI input receipt turn=om_second transport=terminal status=consumed');
      child.send({ type: 'message', content: followingMessage, turnId: 'om_third' } satisfies DaemonToWorker);
      await waitFor(() => events().some(e => e.kind === 'submit' && e.text === followingMessage),
        20_000, 'the next input to run after the steer receipt');
    }
    // A late retry Enter or a second write would surface here.
    await new Promise(r => setTimeout(r, 3_000));

    const dialogKeys = events().filter(e => e.kind === 'dialog-key').map(e => e.text);
    expect(events().filter(e => e.kind === 'dialog-text'), context()).toEqual([]);
    expect(events().filter(e => e.kind === 'exit' || e.kind === 'login'), context()).toEqual([]);
    expect(dialogKeys, context()).toEqual(['down', 'down', 'enter', 'up', 'enter']);
    expect(events().filter(e => e.kind === 'submit').map(e => e.text), context())
      .toEqual(mode === 'steering' ? [prompt, expected, followingMessage] : [expected]);
    const copyLines = readFileSync(newTranscript, 'utf8').split('\n').filter(l => l.includes(expected));
    expect(copyLines.filter(l => l.includes('"type":"user"')), context()).toHaveLength(1);
    expect(notices(), context()).toEqual([]);
    expect(logs.join(''), context()).toContain(`following the copy as CLI session ${newSession}`);
  } finally {
    if (child) await killProcessTree(child);
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    const privateSocket = join(root, `tmux-${process.getuid?.() ?? 0}`, 'default');
    killPrivateTmuxServer('tmux', privateSocket, { env: privateTmuxEnv(root) });
    rmSync(root, { recursive: true, force: true });
  }
}

it.skipIf(!tmuxAvailable)('answers the startup chooser of a resumed session and submits the held first prompt once',
  () => runOwnerChooserCase('startup'), 180_000);
it.skipIf(!tmuxAvailable)('answers the chooser a running session opens on submit and lets Claude run the queued message once',
  () => runOwnerChooserCase('running'), 180_000);
it.skipIf(!tmuxAvailable)('settles a steer in the authenticated account copy and drains its successor once',
  () => runOwnerChooserCase('steering'), 180_000);
it.skipIf(!tmuxAvailable)('copied screen not recognised, fork reported and session moved: no notice, held prompt delivered once',
  () => runOwnerChooserCase('startup', 'tmux', { forkSignal: true }), 180_000);
it.skipIf(!tmuxAvailable)('copied screen not recognised and no fork reported: notice as before, held prompt delivered once',
  () => runOwnerChooserCase('startup', 'tmux', { forkSignal: false }), 180_000);
// Run:  BOTMUX_HC_TEST_BIN=<herdr-core> npx vitest run --project unit test/worker-claude-account-owner-chooser.integration.test.ts
it.skipIf(!process.env.BOTMUX_HC_TEST_BIN)('hc: answers the startup chooser and submits the held first prompt once',
  () => runOwnerChooserCase('startup', 'hc'), 180_000);
it.skipIf(!process.env.BOTMUX_HC_TEST_BIN)('hc: answers the chooser a running session opens and lets Claude run the queued message once',
  () => runOwnerChooserCase('running', 'hc'), 180_000);
