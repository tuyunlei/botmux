import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../src/config.js';
import * as botRegistry from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { initWorkerPool } from '../src/core/worker-pool.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';

// durableImReplies freezes an IM sink with `answerRequired` when an ordinary
// human turn starts. explicitSendOnly keeps that turn's answer in the model's
// hands, so in a chat where it takes effect the turn must not be marked: no
// frozen required-reply sink, no "required reply missing" receipt.

let botConfig: Partial<botRegistry.BotConfig>;
const dataDir = mkdtempSync(join(tmpdir(), 'botmux-explicit-durable-'));
const defaultDataDir = config.session.dataDir;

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
    botConfig = {
      larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex', replyDelivery: 'send', durableImReplies: true,
    };
    config.session.dataDir = dataDir;
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({
      config: botConfig, resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as ReturnType<typeof botRegistry.getBot>);
    vi.spyOn(botRegistry, 'durableImRepliesEnabled').mockImplementation(() => botConfig.durableImReplies === true);
    vi.spyOn(botRegistry, 'resolveReplyDelivery').mockImplementation(() => botConfig.replyDelivery);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    vi.spyOn(sessionStore, 'getSession').mockReturnValue(undefined);
    initWorkerPool({ sessionReply: vi.fn(), getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() } as any);
  });

  afterEach(() => {
    config.session.dataDir = defaultDataDir;
    vi.restoreAllMocks();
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
