import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = { request: vi.fn() };
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { brand: 'feishu' } })),
  getBotClient: vi.fn(() => ({ request: mocks.request })),
}));
import {
  extractDocumentLinks, extractListenerDocumentLinks, resolveDocumentTitle, resolveListenerDocumentTitles,
} from '../src/services/message-listener-document-titles.js';

describe('listener document title resolution', () => {
  beforeEach(() => mocks.request.mockReset());
  it('accepts deduplicated trusted URLs through common trailing punctuation', () => {
    const docx = 'DocToken1234567890AbCd';
    const wiki = 'WikiToken1234567890AbCd';
    expect(extractListenerDocumentLinks(
      `（https://bytedance.feishu.cn/docx/${docx}）, https://bytedance.feishu.cn/docx/${docx}。 [wiki](https://foo.larkoffice.com/wiki/${wiki}) https://feishu.cn.evil.example/docx/EvilToken1234567890`,
      'feishu',
    )).toEqual([
      expect.objectContaining({ kind: 'docx', token: docx }),
      expect.objectContaining({ kind: 'wiki', token: wiki }),
    ]);
  });
  it('uses the bot tenant API for docx metadata, never a user token', async () => {
    mocks.request.mockResolvedValueOnce({ data: { metas: [{ title: '智能纪要：测试会议' }] } });
    await expect(resolveListenerDocumentTitles('cli_listener', 'https://bytedance.feishu.cn/docx/DocToken123')).resolves.toEqual(['智能纪要：测试会议']);
    expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', url: '/open-apis/drive/v1/metas/batch_query' }));
  });
  it('uses tenant-only node then file metadata for wiki', async () => {
    mocks.request.mockResolvedValueOnce({ data: { node: { obj_token: 'UnderlyingDoc', obj_type: 'docx' } } }).mockResolvedValueOnce({ data: { metas: [{ title: 'Wiki 智能纪要' }] } });
    await expect(resolveListenerDocumentTitles('cli_listener', 'https://foo.larkoffice.com/wiki/WikiToken456')).resolves.toEqual(['Wiki 智能纪要']);
    expect(mocks.request.mock.calls.map(([request]) => request.url)).toEqual(['/open-apis/wiki/v2/spaces/get_node', '/open-apis/drive/v1/metas/batch_query']);
  });
  it('keeps listener matching to docx and wiki: sheet and base links neither match nor use up its five links', async () => {
    const others = Array.from({ length: 5 }, (_, i) => `https://x.feishu.cn/sheets/Sheet${i} https://x.feishu.cn/base/Base${i}`).join(' ');
    const text = `${others} https://x.feishu.cn/docx/DocToken123`;
    expect(extractListenerDocumentLinks(text, 'feishu')).toEqual([expect.objectContaining({ kind: 'docx', token: 'DocToken123' })]);
    mocks.request.mockResolvedValueOnce({ data: { metas: [{ title: '只取文档' }] } });
    await expect(resolveListenerDocumentTitles('cli_listener', text)).resolves.toEqual(['只取文档']);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it('skips a failed lookup and keeps the other titles', async () => {
    mocks.request.mockRejectedValueOnce(Object.assign(new Error('denied'), { response: { status: 400, data: { code: 131006 } } }))
      .mockResolvedValueOnce({ data: { metas: [{ title: '第二篇' }] } });
    await expect(resolveListenerDocumentTitles('cli_listener', 'https://x.feishu.cn/wiki/WikiA https://x.feishu.cn/docx/DocB')).resolves.toEqual(['第二篇']);
  });
});

describe('document links with a title or a reason', () => {
  beforeEach(() => mocks.request.mockReset());
  it('extracts all four kinds, without query or trailing punctuation', () => {
    expect(extractDocumentLinks('https://x.feishu.cn/sheets/ShtA?sheet=1， https://x.feishu.cn/base/BasA?table=t https://x.feishu.cn/docx/DocA https://x.feishu.cn/wiki/WikA。', 'feishu')
      .map(link => [link.kind, link.token])).toEqual([['sheets', 'ShtA'], ['base', 'BasA'], ['docx', 'DocA'], ['wiki', 'WikA']]);
  });
  it.each([
    ['sheets', 'sheet'], ['base', 'bitable'], ['docx', 'docx'],
  ] as const)('looks up %s as %s metadata', async (kind, type) => {
    mocks.request.mockResolvedValueOnce({ code: 0, data: { metas: [{ title: 'T' }] } });
    await expect(resolveDocumentTitle('cli_x', { kind, token: 'Tok', url: 'u' })).resolves.toEqual({ kind, token: 'Tok', url: 'u', title: 'T' });
    expect(mocks.request.mock.calls[0][0].data).toEqual({ request_docs: [{ doc_token: 'Tok', doc_type: type }] });
  });
  it.each([
    [{ data: { metas: [], failed_list: [{ code: 970003 }] } }, 'forbidden'],
    [{ data: { metas: [], failed_list: [{ code: 970005 }] } }, 'not_found'],
    [{ data: { metas: [], failed_list: [{ code: 970002 }] } }, 'unsupported'],
    [{ data: { metas: [{ title: '  ' }] } }, 'unavailable'],
    [{ code: 99991672, msg: 'scope' }, 'forbidden'],
  ])('names the reason for %j', async (answer, missing) => {
    mocks.request.mockResolvedValueOnce(answer);
    await expect(resolveDocumentTitle('cli_x', { kind: 'docx', token: 'Tok', url: 'u' })).resolves.toMatchObject({ missing });
  });
  it('a wiki node Feishu refuses is forbidden; a lost connection is unavailable', async () => {
    mocks.request.mockRejectedValueOnce(Object.assign(new Error('denied'), { response: { status: 400, data: { code: 131006 } } }));
    await expect(resolveDocumentTitle('cli_x', { kind: 'wiki', token: 'W', url: 'u' })).resolves.toMatchObject({ missing: 'forbidden' });
    mocks.request.mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await expect(resolveDocumentTitle('cli_x', { kind: 'docx', token: 'D', url: 'u' })).resolves.toMatchObject({ missing: 'unavailable' });
  });
});
