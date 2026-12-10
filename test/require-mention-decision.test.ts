import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeGlobalConfig } from '../src/global-config.js';
import {
  ensureManagedOriginAttestationDirectory,
  managedOriginCapabilityPath,
  managedOriginIsolationMarkerPath,
  replaceManagedOriginCapabilityFile,
} from '../src/core/managed-origin-capability.js';
import {
  MANAGED_ORIGIN_PROOF_DOMAIN,
  writeManagedOriginAttestationProof,
} from '../src/core/managed-origin-attestation.js';
import { resolveRequireMentionDecision } from '../src/services/send-policy.js';
import { botDefaultsPayload, sparseOverridesFromRawBotConfig } from '../src/dashboard/bot-payload.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { spawnSyncTsScript, spawnTsScript } from './helpers/ts-runner.js';

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const APP = 'cli_mention_gate';
const SESSION = 'sid_mention_gate';
const CHAT = 'oc_mention_gate';
const HUMAN = `ou_${'requester'.padEnd(32, '0')}`;
const TURN = 'om_turn_gate';

describe('resolveRequireMentionDecision precedence', () => {
  it('defaults to true when nothing is configured', () => {
    expect(resolveRequireMentionDecision()).toBe(true);
    expect(resolveRequireMentionDecision({ env: {} })).toBe(true);
  });

  it('lets config.json send.requireMentionDecision=false override the default', () => {
    expect(resolveRequireMentionDecision({
      env: {},
      globalRequireMentionDecision: false,
    })).toBe(false);
    expect(normalizeGlobalConfig({ send: { requireMentionDecision: false } })).toEqual({
      send: { requireMentionDecision: false },
    });
    expect(normalizeGlobalConfig({ send: { requireMentionDecision: 'false' } })).toEqual({});
  });

  it('lets per-bot requireMentionDecision override both default true and config.json false', () => {
    expect(resolveRequireMentionDecision({
      env: {},
      botRequireMentionDecision: false,
      globalRequireMentionDecision: true,
    })).toBe(false);
    expect(resolveRequireMentionDecision({
      env: {},
      botRequireMentionDecision: true,
      globalRequireMentionDecision: false,
    })).toBe(true);
  });

  it('gives non-empty BOTMUX_REQUIRE_MENTION_DECISION env highest precedence', () => {
    expect(resolveRequireMentionDecision({
      env: { BOTMUX_REQUIRE_MENTION_DECISION: 'false' },
      botRequireMentionDecision: true,
      globalRequireMentionDecision: true,
    })).toBe(false);
    expect(resolveRequireMentionDecision({
      env: { BOTMUX_REQUIRE_MENTION_DECISION: 'TRUE' },
      botRequireMentionDecision: false,
      globalRequireMentionDecision: false,
    })).toBe(true);
    // Blank or invalid env values do not override lower tiers.
    expect(resolveRequireMentionDecision({
      env: { BOTMUX_REQUIRE_MENTION_DECISION: '   ' },
      botRequireMentionDecision: false,
      globalRequireMentionDecision: true,
    })).toBe(false);
    expect(resolveRequireMentionDecision({
      env: { BOTMUX_REQUIRE_MENTION_DECISION: 'maybe' },
      botRequireMentionDecision: false,
      globalRequireMentionDecision: true,
    })).toBe(false);
  });

  it('surfaces tri-state requireMentionDecision in dashboard payload and offline sparse overrides', () => {
    expect(botDefaultsPayload({ larkAppId: APP }, {}).requireMentionDecision).toBeNull();
    expect(botDefaultsPayload({ larkAppId: APP }, { requireMentionDecision: false }).requireMentionDecision).toBe(false);
    expect(botDefaultsPayload({ larkAppId: APP }, { requireMentionDecision: true }).requireMentionDecision).toBe(true);
    expect(sparseOverridesFromRawBotConfig({ requireMentionDecision: false }).requireMentionDecision).toBe(false);
    expect(sparseOverridesFromRawBotConfig({ requireMentionDecision: true }).requireMentionDecision).toBe(true);
    expect(sparseOverridesFromRawBotConfig({}).requireMentionDecision).toBeUndefined();
  });
});

function runSendWithConfig(input: {
  bot?: Record<string, unknown>;
  globalConfig?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  args?: string[];
}): { status: number | null; stdout: string; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), 'botmux-req-mention-'));
  const dataDir = join(root, 'data');
  try {
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    mkdirSync(join(root, '.botmux'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: SESSION, turnId: TURN }));
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'dsh', replyCardMode: 'legacy', ...input.bot,
    }]));
    if (input.globalConfig) {
      writeFileSync(join(root, '.botmux', 'config.json'), JSON.stringify(input.globalConfig));
    }
    writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([{ larkAppId: APP, botName: 'Self', botOpenId: 'ou_self' }]));
    seedPersistedSessionRows(dataDir, APP, {
      [SESSION]: {
        sessionId: SESSION, larkAppId: APP, chatId: CHAT, scope: 'chat', status: 'active', cliId: 'dsh',
        chatType: 'group', workingDir: root,
        turnReplyContexts: {
          [TURN]: {
            target: { mode: 'plain', chatId: CHAT },
            sourceMessageId: TURN,
            quoteTargetId: TURN,
            replyTargetSenderOpenId: HUMAN,
            replyTargetSenderIsBot: false,
          },
        },
        replyTargets: {
          [TURN]: {
            updatedAt: '2026-12-10T00:00:00.000Z',
            senderOpenId: HUMAN,
            participants: [{ openId: HUMAN, name: '张三', isBot: false }],
            participantsIncomplete: false,
          },
        },
      },
    });
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTS_CONFIG: join(root, 'bots.json'),
      BOTMUX_SESSION_ID: SESSION,
      BOTMUX_LARK_APP_ID: APP,
      BOTMUX_TURN_ID: TURN,
      BOTMUX_TEST_CAPTURE_HTTP: '1',
    };
    for (const [k, v] of Object.entries(input.env ?? {})) {
      if (v !== undefined) env[k] = v;
    }
    const res = spawnSyncTsScript(fixture, ['send', ...(input.args ?? ['hello without mention flag'])], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    return { status: res.status, stdout: String(res.stdout), stderr: String(res.stderr) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('cmdSend requireMentionDecision end-to-end', () => {
  it('enforces all precedence combinations across env, bots.json, config.json, and default true', () => {
    // 1. All unset -> default true -> exit 2
    expect(runSendWithConfig({}).status).toBe(2);
    // 2. config.json false overrides default true -> exit 0
    expect(runSendWithConfig({ globalConfig: { send: { requireMentionDecision: false } } }).status).toBe(0);
    // 3. bot true overrides config.json false -> exit 2
    expect(runSendWithConfig({
      bot: { requireMentionDecision: true },
      globalConfig: { send: { requireMentionDecision: false } },
    }).status).toBe(2);
    // 4. bot false overrides default true -> exit 0
    expect(runSendWithConfig({ bot: { requireMentionDecision: false } }).status).toBe(0);
    // 5. env false overrides bot true -> exit 0
    expect(runSendWithConfig({
      bot: { requireMentionDecision: true },
      env: { BOTMUX_REQUIRE_MENTION_DECISION: 'false' },
    }).status).toBe(0);
    // 6. env true overrides bot false -> exit 2
    expect(runSendWithConfig({
      bot: { requireMentionDecision: false },
      env: { BOTMUX_REQUIRE_MENTION_DECISION: 'true' },
    }).status).toBe(2);
  });

  it.each([false, true] as const)('honors isolatedManagedOriginCtx.requireMentionDecision=%s in a read-only sandbox where bots.json is unreadable', async attested => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-isolated-mention-'));
    const dataDir = join(root, 'data');
    const channelId = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const capability = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const botsPath = join(root, 'bots.json');
    const markerPath = join(dataDir, '.botmux-cli-pids', String(process.pid));

    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        if (req.url !== '/api/session-origin/attest' || parsed.originCapability !== capability) {
          res.writeHead(403).end();
          return;
        }
        writeManagedOriginAttestationProof({
          dataDir,
          proof: {
            domain: MANAGED_ORIGIN_PROOF_DOMAIN,
            version: 1,
            nonce: parsed.nonce,
            channelId,
            sessionId: SESSION,
            turnId: TURN,
            larkAppId: APP,
            larkTransportEnabled: true,
            requireMentionDecision: attested,
            requiresCodexAppLedger: false,
            issuedAtMs: Date.now(),
          },
        });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      });
    });

    try {
      mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
      writeFileSync(markerPath, JSON.stringify({ sessionId: SESSION, turnId: TURN }));
      chmodSync(markerPath, 0o000);
      writeFileSync(botsPath, JSON.stringify([{ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'dsh' }]));
      chmodSync(botsPath, 0o000);
      expect(() => readFileSync(botsPath)).toThrow();
      const botHome = join(root, 'bots', APP);
      mkdirSync(botHome, { recursive: true });
      writeFileSync(join(botHome, 'send-cred.json'), JSON.stringify({ larkAppSecret: 'test-secret' }));
      writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([{ larkAppId: APP, botName: 'Self', botOpenId: 'ou_self' }]));
      seedPersistedSessionRows(dataDir, APP, {
        [SESSION]: {
          sessionId: SESSION, larkAppId: APP, chatId: CHAT, scope: 'chat', status: 'active', cliId: 'dsh',
          chatType: 'group', workingDir: root,
          turnReplyContexts: {
            [TURN]: {
              target: { mode: 'plain', chatId: CHAT },
              sourceMessageId: TURN,
              quoteTargetId: TURN,
              replyTargetSenderOpenId: HUMAN,
              replyTargetSenderIsBot: false,
            },
          },
          replyTargets: {
            [TURN]: {
              updatedAt: '2026-12-10T00:00:00.000Z',
              senderOpenId: HUMAN,
              participants: [{ openId: HUMAN, name: '张三', isBot: false }],
              participantsIncomplete: false,
            },
          },
        },
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      ensureManagedOriginAttestationDirectory(dataDir, SESSION, channelId);
      rmSync(managedOriginIsolationMarkerPath(dataDir, SESSION, channelId));
      replaceManagedOriginCapabilityFile(
        managedOriginCapabilityPath(dataDir, SESSION, channelId),
        JSON.stringify({ sessionId: SESSION, channelId, capability, ipcPort: (server.address() as AddressInfo).port }),
      );

      const child = spawnTsScript(fixture, ['send', 'hello from sandbox'], {
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: root,
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: botsPath,
          BOTMUX_LARK_APP_ID: APP,
          BOTMUX_SESSION_ID: SESSION,
          BOTMUX_ORIGIN_CHANNEL_ID: channelId,
          BOTMUX_CHAT_ID: CHAT,
          BOTMUX_SESSION_SCOPE: 'chat',
          BOTMUX_TEST_CAPTURE_HTTP: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        let stdout = '', stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', reject);
        child.on('close', status => resolve({ status, stdout, stderr }));
      });
      expect(result.status, result.stderr + result.stdout).toBe(attested ? 2 : 0);
    } finally {
      server.close();
      try { chmodSync(botsPath, 0o600); } catch {}
      try { chmodSync(markerPath, 0o600); } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  });
});
