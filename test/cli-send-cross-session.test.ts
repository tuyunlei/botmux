import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import type { DaemonSession } from '../src/core/types.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));

function session(id: string, chatId: string, home: string, scope: 'chat' | 'thread', root: string): DaemonSession {
  return { scope, chatId, session: {
    sessionId: id, status: 'active', cliId: 'codex', larkAppId: 'cli_test', chatId,
    rootMessageId: root, scope, chatType: 'group', workingDir: home,
  } } as DaemonSession;
}

/** A turn of session `origin` (chat A) sends into another session (chat B)
 * with `--session-id`. The current turn's message lives in chat A, so it
 * must never become the reply target: Feishu would post the reply in A. */
function setup(targetScope: 'chat' | 'thread') {
  const home = mkdtempSync(join(tmpdir(), 'cross-session-send-'));
  const data = join(home, 'data');
  mkdirSync(join(data, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(data, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: 'origin', turnId: 'om_origin' }));
  writeFileSync(join(home, 'bots.json'), JSON.stringify([{
    larkAppId: 'cli_test', larkAppSecret: 'test', cliId: 'codex', replyCardMode: 'legacy',
  }]));
  const origin = session('origin', 'oc_a', home, 'chat', 'oc_a');
  beginReplyTargetTurn(origin, undefined, 'om_origin', new Date().toISOString(), {
    senderOpenId: 'ou_a', participants: [{ openId: 'ou_a', isBot: false }],
  });
  const target = session('target', 'oc_b', home, targetScope, targetScope === 'thread' ? 'om_b_root' : 'oc_b');
  if (targetScope === 'thread') {
    beginReplyTargetTurn(target, 'om_b_root', 'om_b_last', new Date().toISOString(), {
      senderOpenId: 'ou_b', participants: [{ openId: 'ou_b', isBot: false }], inThread: true,
    });
  }
  seedPersistedSessionRows(data, 'cli_test', { origin: origin.session, target: target.session });
  return {
    close: () => rmSync(home, { recursive: true, force: true }),
    run: (args: string[]) => {
      const result = spawnSyncTsScript(fixture, ['send', '--no-mention', ...args, 'note'], {
        cwd: repo, encoding: 'utf8', timeout: 30000,
        env: { PATH: process.env.PATH, HOME: home, BOTS_CONFIG: join(home, 'bots.json'), SESSION_DATA_DIR: data,
          BOTMUX_SESSION_ID: 'origin', BOTMUX_TURN_ID: 'om_origin', BOTMUX_LARK_APP_ID: 'cli_test' },
      });
      return { ...result, writes: String(result.stdout).split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
        .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length))) };
    },
  };
}

describe('send --session-id into another chat', () => {
  it('posts in the target chat and does not quote the current turn', () => {
    const f = setup('chat');
    try {
      const result = f.run(['--session-id', 'target']);
      expect(result.status, String(result.stderr)).toBe(0);
      expect(result.writes).toHaveLength(1);
      expect(result.writes[0].path).not.toContain('om_origin');
      expect(result.writes[0].path).toBe('/open-apis/im/v1/messages');
      expect(result.writes[0].body.receive_id).toBe('oc_b');
    } finally { f.close(); }
  });

  it('replies in the target topic, not to the current turn', () => {
    const f = setup('thread');
    try {
      const result = f.run(['--session-id', 'target']);
      expect(result.status, String(result.stderr)).toBe(0);
      expect(result.writes).toHaveLength(1);
      expect(result.writes[0].path).not.toContain('om_origin');
      expect(result.writes[0].path).toBe('/open-apis/im/v1/messages/om_b_root/reply');
    } finally { f.close(); }
  });
});
