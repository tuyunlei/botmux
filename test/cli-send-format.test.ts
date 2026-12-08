import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

/**
 * `sendFormat: auto` drives the real `botmux send` CLI: the chat's setting
 * picks text, post or card from the body; quotes, mentions and the turn
 * receipt behave as for a card.
 */

const fixture = fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const APP = 'cli_test';
const SESSION = 'sid_format';
const CHAT = 'oc_test';
// A complete open_id shape (`botmux send` rejects truncated ones); built so no
// literal ID sits in the source.
const HUMAN = `ou_${'requester'.padEnd(32, '0')}`;
const TURN = 'om_turn_1';

interface Run { msgType: string; content: any; path: string; stdout: any; stderr: string; raw: string }

function runSend(input: { args: string[]; bot?: Record<string, unknown>; expectStatus?: number; env?: Record<string, string>; dataFiles?: Record<string, unknown>; card?: Record<string, unknown> }): Run {
  const root = mkdtempSync(join(tmpdir(), 'botmux-send-format-'));
  const dataDir = join(root, 'data');
  try {
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: SESSION, turnId: TURN }));
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'dsh', replyCardMode: 'legacy', ...input.bot,
    }]));
    writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([{ larkAppId: APP, botName: 'Self', botOpenId: 'ou_self' }]));
    for (const [name, value] of Object.entries(input.dataFiles ?? {})) writeFileSync(join(dataDir, name), JSON.stringify(value));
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
            updatedAt: '2026-11-27T00:00:00.000Z',
            senderOpenId: HUMAN,
            participants: [{ openId: HUMAN, name: '张三', isBot: false }],
            participantsIncomplete: false,
          },
        },
      },
    });
    const cardPath = join(root, 'card.json');
    if (input.card) writeFileSync(cardPath, JSON.stringify(input.card));
    const result = spawnSyncTsScript(fixture, ['send', ...input.args, ...(input.card ? ['--card-file', cardPath] : [])], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH, HOME: root, SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: join(root, 'bots.json'),
        BOTMUX_SESSION_ID: SESSION, BOTMUX_LARK_APP_ID: APP, BOTMUX_TURN_ID: TURN,
        BOTMUX_TEST_CAPTURE_HTTP: '1',
        ...input.env,
      },
      encoding: 'utf8', timeout: 60_000,
    });
    const stdout = String(result.stdout);
    expect(result.status, String(result.stderr) + stdout).toBe(input.expectStatus ?? 0);
    if ((input.expectStatus ?? 0) !== 0) {
      return { msgType: '', content: undefined, path: '', stdout: undefined, stderr: String(result.stderr), raw: stdout };
    }
    const captured = stdout.split('\n').filter(line => line.startsWith('CAPTURE_REPLY='))
      .map(line => JSON.parse(line.slice('CAPTURE_REPLY='.length)));
    expect(captured.length, stdout).toBe(1);
    const { body, path } = captured[0];
    const json = stdout.split('\n').reverse().find(line => line.startsWith('{"success"'));
    return {
      msgType: body.msg_type, content: JSON.parse(body.content), path,
      stdout: json ? JSON.parse(json) : undefined, stderr: String(result.stderr), raw: stdout,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const AUTO = { chatSendFormat: { [CHAT]: 'auto' } };

describe('botmux send with sendFormat auto', () => {
  it('keeps the card by default', () => {
    const run = runSend({ args: ['--no-mention', '好，我查一下。'] });
    expect(run.msgType).toBe('interactive');
  });

  it('sends plain words as text in an auto chat, quoting the turn message', () => {
    const run = runSend({ args: ['--no-mention', '--quote', TURN, '好，我查一下。'], bot: AUTO, env: { BOTMUX_TEST_PATCH_CHAT_ID: CHAT } });
    expect(run.msgType).toBe('text');
    expect(run.content).toEqual({ text: '好，我查一下。' });
    expect(run.path).toContain(`/messages/${TURN}/reply`);
    expect(run.stdout).toMatchObject({ success: true, msgType: 'text', quotedMessageId: TURN });
  });

  it('turns an inline @Name into a real text mention at that spot', () => {
    const run = runSend({ args: ['--mention', `${HUMAN}:张三`, '收到，@张三 你看下这个。'], bot: AUTO });
    expect(run.msgType).toBe('text');
    expect(run.content.text).toBe(`收到，<at user_id="${HUMAN}">张三</at> 你看下这个。`);
  });

  it('puts --mention-back at the start when the body does not name them', () => {
    const run = runSend({ args: ['--mention-back', '已经合入。'], bot: AUTO });
    expect(run.msgType).toBe('text');
    expect(run.content.text).toBe(`<at user_id="${HUMAN}">张三</at> 已经合入。`);
  });

  it('finds a --mention-back name the body writes and mentions them there', () => {
    const run = runSend({ args: ['--mention-back', '已经合入，@张三 看下。'], bot: AUTO });
    expect(run.content.text).toBe(`已经合入，<at user_id="${HUMAN}">张三</at> 看下。`);
  });

  it('finds the name of a bare --mention open_id from the session participants', () => {
    const run = runSend({ args: ['--mention', HUMAN, '@张三 结论：\n\n- 可以上线'], bot: AUTO });
    expect(run.msgType).toBe('post');
    expect(run.content.zh_cn.content[0][0].text).toBe(`<at user_id="${HUMAN}">张三</at> 结论：\n\n- 可以上线`);
  });

  it('sends lists and bold as a post with an md paragraph and inline mention', () => {
    const run = runSend({ args: ['--mention', `${HUMAN}:张三`, '@张三 结论：\n\n- **可以**上线\n- 回滚见 `report.md`'], bot: AUTO });
    expect(run.msgType).toBe('post');
    const md = run.content.zh_cn.content[0][0];
    expect(md.tag).toBe('md');
    expect(md.text).toBe(`<at user_id="${HUMAN}">张三</at> 结论：\n\n- **可以**上线\n- 回滚见 \`report.md\``);
  });

  it('inlines a --mention-back name written in a card body instead of only the footer', () => {
    const run = runSend({ args: ['--mention-back', '已经合入，@张三 看下。'] });
    expect(run.msgType).toBe('interactive');
    const elements: any[] = run.content.body.elements;
    const body = elements.find(element => element.tag === 'markdown' && element.element_id !== 'botmux_reply_footer');
    const footer = elements.find(element => element.element_id === 'botmux_reply_footer');
    expect(body.content).toContain(`已经合入，<at id=${HUMAN}></at> 看下。`);
    expect(footer?.content ?? '').not.toContain(`<at id=${HUMAN}>`);
  });

  it('keeps a card for a table', () => {
    const run = runSend({ args: ['--no-mention', '| a | b |\n| --- | --- |\n| 1 | 2 |'], bot: AUTO });
    expect(run.msgType).toBe('interactive');
  });

  it('keeps a card for --layout', () => {
    const run = runSend({ args: ['--no-mention', '--layout', 'result', '好了'], bot: AUTO });
    expect(run.msgType).toBe('interactive');
  });

  it('--format forces a type in a card chat and refuses card-only chrome', () => {
    expect(runSend({ args: ['--no-mention', '--format', 'post', '好'] }).msgType).toBe('post');
    expect(runSend({ args: ['--no-mention', '--format', 'auto', '好'] }).msgType).toBe('text');
    expect(runSend({ args: ['--no-mention', '--format', 'card', '好'], bot: AUTO }).msgType).toBe('interactive');
    const refused = runSend({ args: ['--no-mention', '--format', 'text', '--layout', 'result', '好'], expectStatus: 2 });
    expect(refused.stderr).toContain('--format text');
    expect(runSend({ args: ['--no-mention', '--format', 'html', '好'], expectStatus: 2 }).stderr).toContain('--format');
  });

  it('sends a final as text and reports the delivered message', () => {
    const run = runSend({ args: ['--no-mention', '--response-kind', 'final', '做完了。'], bot: AUTO });
    expect(run.msgType).toBe('text');
    expect(run.stdout).toMatchObject({ success: true, messageId: 'om_separate_message', msgType: 'text' });
  });
});

const members = (items: Array<[string, string]>) => ({ BOTMUX_TEST_CHAT_MEMBERS: JSON.stringify(items.map(([member_id, name]) => ({ member_id, name, member_id_type: 'open_id' }))) });
const cardBody = (run: Run) => (run.content.body.elements as any[])
  .filter(element => element.tag === 'markdown' && element.element_id !== 'botmux_reply_footer')
  .map(element => element.content).join('\n');

describe.each(['card', 'text', 'post'])('mention receipts with the footer off (%s)', format => {
  const bot = { replyFooterEnabled: false };
  const send = (args: string[], expectStatus?: number) => runSend({
    args: ['--format', format, ...args], bot, expectStatus,
    env: { BOTMUX_TEST_PATCH_CHAT_ID: CHAT },
  });
  const body = (run: Run) => format === 'card' ? cardBody(run)
    : format === 'text' ? run.content.text : run.content.zh_cn.content[0][0].text;
  const label = '张三';

  it('receipts a native body tag carried by the payload', () => {
    const run = send(['--no-mention', `<at id=${HUMAN}></at> ${label} 看一下。`]);
    expect(body(run)).toContain(format === 'card' ? `<at id=${HUMAN}></at>` : `<at user_id="${HUMAN}">`);
    expect(run.stdout.mentioned).toEqual([{ open_id: HUMAN, name: label }]);
    expect(run.stdout.resolvedMentions).toEqual([]);
  });

  it('keeps the same plain name as prose', () => {
    const run = send(['--no-mention', `${label} 看一下。`]);
    expect(body(run)).toBe(`${label} 看一下。`);
    expect(run.stdout.mentioned).toEqual([]);
  });

  it('refuses an explicit recipient missing from the payload', () => {
    const run = send(['--mention', `${HUMAN}:${label}`, `${label} 看一下。`], 2);
    expect(run.raw).not.toContain('CAPTURE_REPLY=');
    expect(run.stderr).toContain(`${label}：<at id=${HUMAN}></at>`);
  });

  it('quotes without mentioning the quoted sender', () => {
    const run = send(['--no-mention', '--quote', TURN, `${label} 看一下。`]);
    expect(body(run)).toBe(`${label} 看一下。`);
    expect(run.path).toContain(`/messages/${TURN}/reply`);
    expect(run.stdout).toMatchObject({ quotedMessageId: TURN, mentioned: [] });
  });
});

it('leaves a Markdown code example out of the card mention receipt', () => {
  const run = runSend({ args: ['--no-mention', `示例：\`<at id=${HUMAN}></at>\``] });
  expect(cardBody(run)).toContain(`\`<at id=${HUMAN}></at>\``);
  expect(run.stdout.mentioned).toEqual([]);
});

it('refuses a missing explicit recipient before sending into a topic', () => {
  const root = 'om_other_topic';
  const run = runSend({
    args: ['--into', root, '--mention', `${HUMAN}:张三`, '张三 看一下。'],
    bot: { replyFooterRecipients: false },
    env: { BOTMUX_TEST_MESSAGE_PLACEMENTS: JSON.stringify({ [root]: { chat_id: CHAT } }) },
    expectStatus: 2,
  });
  expect(run.raw).not.toContain('CAPTURE_REPLY=');
  expect(run.stderr).toContain(`张三：<at id=${HUMAN}></at>`);
});

it('reports a body tag removed by the provider mention policy as plain text', () => {
  const run = runSend({
    args: ['--no-mention', `<at id=${HUMAN}>张三</at> 看一下。`],
    env: { BOTMUX_LARK_MENTION_POLICY: 'none', BOTMUX_LARK_MENTION_APP_ID: APP },
  });
  expect(cardBody(run)).toBe('张三 看一下。');
  expect(run.stdout.mentioned).toEqual([]);
});

it('leaves a mention-shaped chart data row out of the custom card receipt', () => {
  const content = `<at id=${HUMAN}></at>`;
  const run = runSend({
    args: ['--no-mention'],
    card: { schema: '2.0', body: { elements: [{
      tag: 'chart', chart_spec: { type: 'bar', data: { values: [{ tag: 'markdown', content, count: 1 }] },
        xField: 'tag', yField: 'count' },
    }] } },
  });
  expect(run.content.body.elements[0].chart_spec.data.values[0].content).toBe(content);
  expect(run.stdout.mentioned).toEqual([]);
});

describe('botmux send: @名字 written in the body', () => {
  const people = members([['ou_li', '李四'], ['ou_alice', 'Alice']]);

  it('mentions chat members named in a card body even with --no-mention', () => {
    const run = runSend({ args: ['--no-mention', '@李四 @Alice 帮忙看下这个。'], env: people });
    expect(run.msgType).toBe('interactive');
    expect(cardBody(run)).toContain('<at id=ou_li></at> <at id=ou_alice></at> 帮忙看下这个。');
    expect(run.stdout.mentioned).toEqual([
      { open_id: 'ou_li', name: '李四', written: true },
      { open_id: 'ou_alice', name: 'Alice', written: true },
    ]);
    expect(run.stdout.unresolvedMentions).toBeUndefined();
  });

  it('mentions them in a text body, case-insensitively for Latin names and before punctuation', () => {
    const run = runSend({ args: ['--no-mention', '@李四，@alice看一下。'], bot: AUTO, env: people });
    expect(run.msgType).toBe('text');
    expect(run.content.text).toBe('<at user_id="ou_li">李四</at>，<at user_id="ou_alice">Alice</at>看一下。');
  });

  it('reports ambiguous, unknown and run-on names and leaves them plain', () => {
    const run = runSend({
      args: ['--no-mention', '@王五 @赵六 @李四看下'], bot: AUTO,
      env: members([['ou_w1', '王五'], ['ou_w2', '王五'], ['ou_li', '李四']]),
    });
    expect(run.content.text).toBe('@王五 @赵六 @李四看下');
    expect(run.stdout.unresolvedMentions).toEqual([
      { name: '王五', reason: 'ambiguous', candidates: ['ou_w1', 'ou_w2'] },
      { name: '赵六', reason: 'unknown' },
      { name: '李四看下', reason: 'needs_separator', candidates: ['李四'] },
    ]);
    expect(run.stderr).toContain('@王五（重名）');
  });

  it('matches an English name or nickname from the contact profile', () => {
    const run = runSend({
      args: ['--no-mention', '@小艾 看下'], bot: AUTO,
      env: { ...members([['ou_alice', 'Alice']]), BOTMUX_TEST_CONTACT_USERS: JSON.stringify({ ou_alice: { name: 'Alice', nickname: '小艾' } }) },
    });
    expect(run.content.text).toBe('<at user_id="ou_alice">小艾</at> 看下');
  });

  it('leaves emails, code and URLs alone without reading the members', () => {
    const run = runSend({ args: ['--no-mention', '发 li@example.com，`@李四` 和 https://x.com/@李四 不动'], bot: AUTO, env: people });
    expect(run.msgType).toBe('post');
    expect(run.content.zh_cn.content[0][0].text).toBe('发 li@example.com，`@李四` 和 https://x.com/@李四 不动');
    expect(run.raw).not.toContain('CAPTURE_HTTP_MEMBERS');
  });

  it('mentions a peer bot from the cross-ref, and never the sending bot itself', () => {
    const run = runSend({
      args: ['--no-mention', '@Robo 接一下，@Self 记录'], bot: AUTO, env: people,
      dataFiles: { [`bot-openids-${APP}.json`]: { Robo: 'ou_robo', Self: 'ou_self_seen' } },
    });
    expect(run.content.text).toBe('<at user_id="ou_robo">Robo</at> 接一下，@Self 记录');
    expect(run.stdout.unresolvedMentions).toBeUndefined();
  });

  it('falls back to the session participants when the member list cannot be read', () => {
    const run = runSend({ args: ['--no-mention', '@张三 @李四 看下'], bot: AUTO, env: { BOTMUX_TEST_CHAT_MEMBERS: 'fail' } });
    expect(run.content.text).toBe(`<at user_id="${HUMAN}">张三</at> @李四 看下`);
    expect(run.stdout.unresolvedMentions).toEqual([{ name: '李四', reason: 'unavailable' }]);
  });

  it('stays plain text when writtenMentions is off', () => {
    const run = runSend({ args: ['--no-mention', '@李四 看下'], bot: { ...AUTO, writtenMentions: false }, env: people });
    expect(run.content.text).toBe('@李四 看下');
    expect(run.raw).not.toContain('CAPTURE_HTTP_MEMBERS');
  });

  it('keeps --mention working next to a written member name', () => {
    const run = runSend({ args: ['--mention', `${HUMAN}:张三`, '@张三 @李四 看下'], bot: AUTO, env: people });
    expect(run.content.text).toBe(`<at user_id="${HUMAN}">张三</at> <at user_id="ou_li">李四</at> 看下`);
  });
});
