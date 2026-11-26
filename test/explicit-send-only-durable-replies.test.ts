import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// durableImReplies freezes an IM sink with `answerRequired` when an ordinary
// human turn starts. explicitSendOnly keeps that turn's answer in the model's
// hands, so in a chat where it takes effect the turn must not be marked: no
// frozen required-reply sink, no "required reply missing" receipt.

const botConfig: Record<string, unknown> = {};
const dataDir = mkdtempSync(join(tmpdir(), 'botmux-explicit-durable-'));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { get dataDir() { return dataDir; } },
    daemon: { backendType: 'pty', cliId: 'codex' },
  },
}));

vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBot: vi.fn(() => ({ config: botConfig, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot' })),
  durableImRepliesEnabled: vi.fn(() => botConfig.durableImReplies === true),
  resolveReplyDelivery: vi.fn(() => botConfig.replyDelivery),
}));

vi.mock('../src/services/session-store.js', () => ({
  updateSession: vi.fn(),
  getSession: vi.fn(),
}));

const { initWorkerPool } = await import('../src/core/worker-pool.js');
const { outputDeliveryJournal } = await import('../src/services/output-delivery-journal.js');
const { beginReplyTargetTurn } = await import('../src/core/reply-target.js');

let counter = 0;
function startHumanTurn(chatId: string): { sessionId: string; turnId: string } {
  counter += 1;
  const sessionId = `session-${counter}`;
  const turnId = `om_turn_${counter}`;
  const ds = {
    larkAppId: 'app_test',
    chatId,
    chatType: 'group',
    scope: 'chat',
    session: { sessionId, status: 'active', chatId, cliId: botConfig.cliId },
  } as any;
  beginReplyTargetTurn(ds, undefined, turnId, undefined, {
    senderOpenId: 'ou_person',
    participants: [{ openId: 'ou_person', isBot: false } as any],
    sourceMessageId: turnId,
  });
  return { sessionId, turnId };
}

function frozenSink(started: { sessionId: string; turnId: string }) {
  return outputDeliveryJournal(dataDir, 'app_test').sink(started.sessionId, started.turnId);
}

describe('durableImReplies under explicitSendOnly', () => {
  beforeEach(() => {
    for (const key of Object.keys(botConfig)) delete botConfig[key];
    Object.assign(botConfig, {
      larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex', replyDelivery: 'send', durableImReplies: true,
    });
    initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() } as any);
  });

  afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

  it('marks an ordinary human turn answerRequired without explicitSendOnly (upstream behaviour)', () => {
    expect(frozenSink(startHumanTurn('oc_plain'))).toMatchObject({ kind: 'im', answerRequired: true });
  });

  it('does not mark the turn where explicitSendOnly takes effect', () => {
    botConfig.explicitSendOnly = true;
    expect(frozenSink(startHumanTurn('oc_quiet'))?.answerRequired).toBeUndefined();
  });

  it('restores upstream behaviour in a chat that turns explicitSendOnly off', () => {
    Object.assign(botConfig, { explicitSendOnly: true, chatExplicitSendOnly: { oc_auto: false } });
    expect(frozenSink(startHumanTurn('oc_auto'))).toMatchObject({ kind: 'im', answerRequired: true });
    expect(frozenSink(startHumanTurn('oc_other'))?.answerRequired).toBeUndefined();
  });

  it('a chat-level explicitSendOnly alone is enough', () => {
    botConfig.chatExplicitSendOnly = { oc_quiet: true };
    expect(frozenSink(startHumanTurn('oc_quiet'))?.answerRequired).toBeUndefined();
    expect(frozenSink(startHumanTurn('oc_else'))).toMatchObject({ kind: 'im', answerRequired: true });
  });
});
