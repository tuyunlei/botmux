/**
 * `@名字` written in a send body → chat member (pure resolver).
 *
 * Run: pnpm vitest run test/written-mentions.test.ts
 */
import { describe, expect, it } from 'vitest';
import { applyInlineMentions } from '../src/im/lark/inline-mentions.js';
import { resolveWrittenMentions, writtenMentionTokens, wantsMoreNames } from '../src/im/lark/written-mentions.js';

const directory = [
  { openId: 'ou_li', names: ['李四'] },
  { openId: 'ou_alice', names: ['Alice', '小艾'] },
  { openId: 'ou_w1', names: ['王五'] },
  { openId: 'ou_w2', names: ['王五'] },
  { openId: 'ou_bot', names: ['Build Bot v2'], kind: 'bot' as const },
];

const resolve = (text: string, extra: Partial<Parameters<typeof resolveWrittenMentions>[0]> = {}) =>
  resolveWrittenMentions({ texts: [text], directory, ...extra });

describe('writtenMentionTokens', () => {
  it('skips emails, URLs, code and existing <at> tags', () => {
    const text = 'li@example.com 张三@corp.cn `@李四` ```\n@李四\n``` https://x.com/@李四 <at id=ou_x>@李四</at> @李四';
    expect(writtenMentionTokens(text).map(t => t.token)).toEqual(['李四']);
  });

  it('stops a token at whitespace and punctuation, CJK and Latin', () => {
    expect(writtenMentionTokens('@李四，@Alice: @王五。@A.').map(t => t.token)).toEqual(['李四', 'Alice', '王五', 'A']);
  });
});

describe('resolveWrittenMentions', () => {
  it('resolves display names and aliases', () => {
    const r = resolve('@李四 @小艾 @Build Bot v2 看下');
    expect(r.mentions).toEqual([
      { open_id: 'ou_li', name: '李四' },
      { open_id: 'ou_alice', name: '小艾' },
      { open_id: 'ou_bot', name: 'Build Bot v2' },
    ]);
    expect(r.unresolved).toEqual([]);
  });

  it('reports an ambiguous name with its candidates', () => {
    expect(resolve('@王五 看下').unresolved).toEqual([{ name: '王五', reason: 'ambiguous', candidates: ['ou_w1', 'ou_w2'] }]);
  });

  it('lets an explicit --mention settle an ambiguous name', () => {
    const r = resolve('@王五 看下', { explicit: [{ open_id: 'ou_w2', name: '王五' }] });
    expect(r.unresolved).toEqual([]);
    expect(r.mentions).toEqual([]);
  });

  it('reports unknown names, run-on names and unreadable members', () => {
    expect(resolve('@赵六 看下').unresolved).toEqual([{ name: '赵六', reason: 'unknown' }]);
    expect(resolve('@李四看下').unresolved).toEqual([{ name: '李四看下', reason: 'needs_separator', candidates: ['李四'] }]);
    expect(resolve('@赵六', { membersUnavailable: true }).unresolved).toEqual([{ name: '赵六', reason: 'unavailable' }]);
    expect(wantsMoreNames(resolve('@赵六').unresolved)).toBe(true);
  });

  it('ignores the sending bot’s own names', () => {
    expect(resolve('@小助手 记一下', { ignoreNames: ['小助手'] }).unresolved).toEqual([]);
  });

  it('agrees with applyInlineMentions on what it rewrites', () => {
    const text = '@李四，@alice看一下；@Alice2 不是 Alice，邮件 alice@example.com';
    const r = resolve(text);
    const out = applyInlineMentions(text, r.mentions);
    expect(out.text).toBe('<at id=ou_li></at>，<at id=ou_alice></at>看一下；@Alice2 不是 Alice，邮件 alice@example.com');
    expect(r.unresolved).toEqual([{ name: 'Alice2', reason: 'needs_separator', candidates: ['Alice'] }]);
  });
});

describe('applyInlineMentions boundaries', () => {
  it('ends a Latin name at a CJK character but not at a Latin one', () => {
    const alice = [{ open_id: 'ou_alice', name: 'Alice' }];
    expect(applyInlineMentions('@Alice看下', alice).text).toBe('<at id=ou_alice></at>看下');
    expect(applyInlineMentions('@Alicex 看下', alice).text).toBe('@Alicex 看下');
  });

  it('leaves an @ inside a URL alone', () => {
    expect(applyInlineMentions('见 https://x.com/@Alice', [{ open_id: 'ou_alice', name: 'Alice' }]).text).toBe('见 https://x.com/@Alice');
  });
});
