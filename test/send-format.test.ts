import { describe, expect, it } from 'vitest';
import {
  buildPostMessageContent,
  classifySendBody,
  imMentionTag,
  prependMentions,
  resolvePostImages,
  sendFormatFor,
} from '../src/im/lark/send-format.js';
import { applyInlineMentions } from '../src/im/lark/inline-mentions.js';
import { parseBotConfigsFromText } from '../src/bot-registry.js';
import { validateRelayRequest } from '../src/adapters/backend/sandbox.js';

const tier = (body: string, imageCount = 0) => classifySendBody(body, { imageCount }).tier;

describe('classifySendBody: text', () => {
  it.each([
    ['plain words', '好，我查一下。'],
    ['line breaks and paragraphs', '第一行\n第二行\n\n第二段'],
    ['a bare link', '已合入：https://github.com/o/r/pull/1'],
    ['an @ name', '@李四 你看一下'],
    ['an issue number at line start is not a heading', '#2115 已合入 main'],
    ['a number inside a sentence is not a list', '版本 1. 之后再说，0.5.5 (144) 已发布'],
    ['angle-bracket placeholders that are not tags', 'claude --resume <会话ID> 会重新起进程，密码是 <密码>'],
    ['bullets typed as characters', '• 一\n• 二'],
    ['full-width numbering', '1）先做这个\n2）再做那个'],
    ['a path with stars that do not pair', '结果在 keep/e2e-v3*/runs/*/llm/ 下'],
  ])('%s', (_name, body) => {
    expect(tier(body)).toBe('text');
  });
});

describe('classifySendBody: post', () => {
  it.each([
    ['bold', '结论：**可以上线**。'],
    ['italic', '这是 *重点*'],
    ['strikethrough', '~~旧方案~~'],
    ['inline code', '运行 `botmux restart`'],
    ['fenced code', '```bash\necho hi\n```'],
    ['a quote', '> 原话'],
    ['a bullet list', '要点：\n- 一\n- 二'],
    ['an ordered list', '1. 一\n2. 二'],
    ['a nested list', '- 一\n  - 一点一'],
    ['a labelled link', '[PR](https://github.com/o/r/pull/1)'],
    ['an autolink', '<https://example.com>'],
    ['a rule', '上\n\n---\n\n下'],
    ['an image placeholder', '截图：![](img:0)'],
    ['raw ** that did not pair', '**说明：**正文'],
    ['an escape', '\\*不是斜体\\*'],
    ['an entity', 'a &amp; b'],
  ])('%s', (_name, body) => {
    expect(tier(body)).toBe('post');
  });

  it('attached images make plain words post', () => {
    expect(tier('看图', 1)).toBe('post');
    expect(tier('', 2)).toBe('post');
  });
});

describe('classifySendBody: card', () => {
  it.each([
    ['an ATX heading', '## 结论\n正文'],
    ['a setext heading', '结论\n===\n正文'],
    ['a table', '| a | b |\n| --- | --- |\n| 1 | 2 |'],
    ['a pipe row without a separator', '| a | b |\n| 1 | 2 |'],
    ['a task list', '- [ ] 待办\n- [x] 完成'],
    ['a font tag', "<font color='red'>红</font>"],
    ['a hand-written at tag', '<at id=ou_x></at> 看下'],
    ['indented code', '说明：\n\n    code line'],
    ['a chart', '```vega-lite\n{}\n```'],
    ['a local link', '[报告](/Users/me/report.md)'],
    ['an external image', '![x](https://example.com/a.png)'],
    ['side-by-side images', '![](img:0,1)'],
  ])('%s', (_name, body) => {
    expect(tier(body)).toBe('card');
  });

  it('reports why', () => {
    expect(classifySendBody('## 标题\n\n- 一').reasons).toEqual(['heading']);
  });
});

describe('mentions for text and post', () => {
  it('renders the text/post form', () => {
    expect(imMentionTag('ou_1', '张三')).toBe('<at user_id="ou_1">张三</at>');
    expect(imMentionTag('ou_1')).toBe('<at user_id="ou_1"></at>');
  });

  it('inlines @Name with the text/post form and keeps the card form by default', () => {
    const mentions = [{ open_id: 'ou_1', name: '李四' }];
    expect(applyInlineMentions('@李四 你看下', mentions, imMentionTag))
      .toEqual({ text: '<at user_id="ou_1">李四</at> 你看下', usedIds: new Set(['ou_1']) });
    expect(applyInlineMentions('@李四 你看下', mentions).text).toBe('<at id=ou_1></at> 你看下');
  });

  it('puts mentions not written in the body at the start', () => {
    const tag = imMentionTag('ou_1');
    expect(prependMentions('好了', [tag], 'text')).toBe(`${tag} 好了`);
    expect(prependMentions('结论：**好**', [tag], 'post')).toBe(`${tag} 结论：**好**`);
    // A body that opens with a block keeps the block intact.
    expect(prependMentions('- 一\n- 二', [tag], 'post')).toBe(`${tag}\n\n- 一\n- 二`);
    expect(prependMentions('好了', [], 'text')).toBe('好了');
  });
});

describe('message content', () => {
  it('builds the post payload', () => {
    expect(JSON.parse(buildPostMessageContent('**hi**'))).toEqual({
      zh_cn: { title: '', content: [[{ tag: 'md', text: '**hi**' }]] },
    });
  });

  it('resolves image placeholders and appends unreferenced images', () => {
    expect(resolvePostImages('看 ![a](img:1)', ['img_v3_a', 'img_v3_b']))
      .toBe('看 ![a](img_v3_b)\n\n![](img_v3_a)');
    expect(resolvePostImages('', ['img_v3_a'])).toBe('![](img_v3_a)');
  });
});

describe('sendFormat configuration', () => {
  it('defaults to card and lets the chat override the bot', () => {
    expect(sendFormatFor(undefined, 'oc_a')).toBe('card');
    expect(sendFormatFor({ sendFormat: 'auto' }, 'oc_a')).toBe('auto');
    expect(sendFormatFor({ chatSendFormat: { oc_a: 'auto' } }, 'oc_a')).toBe('auto');
    expect(sendFormatFor({ chatSendFormat: { oc_a: 'auto' } }, 'oc_b')).toBe('card');
    expect(sendFormatFor({ sendFormat: 'auto', chatSendFormat: { oc_a: 'card' } }, 'oc_a')).toBe('card');
  });

  it('parses sendFormat and chatSendFormat from bots.json and drops invalid values', () => {
    const [bot] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_x', larkAppSecret: 's', cliId: 'claude-code',
      sendFormat: 'auto', chatSendFormat: { oc_a: 'card', oc_b: 'post', bad: 'auto' },
    }]));
    expect(bot.sendFormat).toBe('auto');
    expect(bot.chatSendFormat).toEqual({ oc_a: 'card' });
    const [plain] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'cli_y', larkAppSecret: 's', cliId: 'claude-code', sendFormat: 'text',
    }]));
    expect(plain.sendFormat).toBeUndefined();
  });
});

describe('sandbox relay', () => {
  const base = { command: 'send', contentFile: 'c.md', images: [], attachments: [] };
  it('forwards --format and validates its value', () => {
    const ok = validateRelayRequest({ ...base, flags: ['--format', 'post'] } as never);
    expect(ok.ok && ok.value.flags).toEqual(['--format', 'post']);
    const bad = validateRelayRequest({ ...base, flags: ['--format', 'html'] } as never);
    expect(bad.ok).toBe(false);
  });
});
