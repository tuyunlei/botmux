/**
 * A plugin asks for the titles of documents linked in one message. The host
 * reads the message as the plugin's own `lark.read` would, takes the links
 * from it, and answers per link with a title or why there is none.
 */
import './helpers/require-fenced-data-dir.js';
import type { IncomingMessage } from 'node:http';
import * as Lark from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import type { PluginGrant } from '../src/core/plugins/grants.js';
import { readPluginGrants } from '../src/core/plugins/grants.js';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { handlePluginDocTitles, MAX_TITLED_LINKS, type DocTitlesDeps } from '../src/core/plugins/lark/doc-titles.js';
import { isPluginLarkReadRoute, type LedgerLine, type RawRead } from '../src/core/plugins/lark/host-api.js';
import { docTitlesDeps } from '../src/core/plugins/lark/install.js';
import type { DocumentLink } from '../src/services/message-listener-document-titles.js';
import type { LarkGet } from '../src/im/lark/transport/hooks.js';

const appId = 'cli_fixture_doc_titles';
const chat = 'oc_fixture_in';
const outside = 'oc_fixture_out';
const token = 'fixture-token';
const docx = 'DocxToken1234567890Ab';
const sheet = 'SheetToken1234567890A';
const base = 'BaseToken1234567890Ab';
const wiki = 'WikiToken1234567890Ab';

afterEach(() => { vi.restoreAllMocks(); });

const grantOf = (rules: Array<{ scope: object; capabilities: string[] }>): PluginGrant =>
  readPluginGrants({ reader: rules }, isEventType)!.reader!;
const fullGrant = grantOf([{ scope: { chats: [chat] }, capabilities: ['lark.read', 'lark.read.doc_titles'] }]);

const ok = (body: unknown): RawRead => ({ kind: 'response', response: { status: 200, headers: {}, body } });
const message = (content: unknown, chatId = chat, extra: object = {}) => ok({ code: 0, data: { items: [
  { message_id: 'om_m', chat_id: chatId, msg_type: 'interactive', body: { content: JSON.stringify(content) }, ...extra },
] } });

function deps(overrides: Partial<DocTitlesDeps> = {}) {
  const reads: LarkGet[] = [];
  const looked: DocumentLink[] = [];
  const ledger: LedgerLine[] = [];
  const value: DocTitlesDeps = {
    servesApp: id => id === appId,
    grant: (_app, plugin) => plugin === 'reader' ? fullGrant : undefined,
    tokenMatches: (_plugin, candidate) => candidate === token,
    readDirect: async request => { reads.push(request); return message({ text: `see https://x.feishu.cn/docx/${docx}` }); },
    chatOfMessage: async () => undefined,
    ledger: (_app, line) => { ledger.push(line); },
    brand: () => 'feishu',
    documentTitle: async (_app, link) => { looked.push(link); return { ...link, title: `title of ${link.token}` }; },
    ...overrides,
  };
  return { value, reads, looked, ledger };
}

const request = (path: string, headers: Record<string, string> = {}) => ({
  method: 'GET', url: `/api/plugins/lark/v1/message-doc-titles/${path}`,
  headers: { authorization: `Bearer ${token}`, 'x-botmux-plugin': 'reader', 'x-lark-app-id': appId, ...headers },
}) as unknown as IncomingMessage;

describe('who may ask', () => {
  it('is a plugin read route, authenticated by the plugin token', () => {
    expect(isPluginLarkReadRoute('GET', '/api/plugins/lark/v1/message-doc-titles/om_m')).toBe(true);
    expect(isPluginLarkReadRoute('POST', '/api/plugins/lark/v1/message-doc-titles/om_m')).toBe(false);
  });

  it.each([
    ['a wrong token', { authorization: 'Bearer nope' }, 'unauthenticated'],
    ['a browser origin', { origin: 'http://evil.example' }, 'origin'],
    ['another app', { 'x-lark-app-id': 'cli_other' }, 'app'],
  ])('refuses %s before reading anything', async (_label, headers, reason) => {
    const { value, reads, looked } = deps();
    const result = await handlePluginDocTitles(request('om_m', headers), value);
    expect(result.headers['x-botmux-denied']).toBe(reason);
    expect([reads, looked]).toEqual([[], []]);
  });

  it('refuses a plugin that holds lark.read but not lark.read.doc_titles, before reading', async () => {
    const { value, reads } = deps({ grant: () => grantOf([{ scope: { chats: [chat] }, capabilities: ['lark.read'] }]) });
    expect((await handlePluginDocTitles(request('om_m'), value)).headers['x-botmux-denied']).toBe('grant');
    expect(reads).toEqual([]);
  });

  it('takes only a message ID: no document token, URL or query', async () => {
    const { value, reads } = deps();
    for (const path of [`${docx}`, 'om_m?doc=x', 'om_m/extra']) {
      expect((await handlePluginDocTitles(request(path), value)).headers['x-botmux-denied']).toBe('route');
    }
    expect(reads).toEqual([]);
  });

  it('needs the plugin to be able to read the message itself', async () => {
    const { value, looked } = deps({ grant: () => grantOf([{ scope: { chats: [chat] }, capabilities: ['lark.read.doc_titles'] }]) });
    expect((await handlePluginDocTitles(request('om_m'), value)).headers['x-botmux-denied']).toBe('grant');
    expect(looked).toEqual([]);
  });

  it('answers only for a message in a chat where doc titles are granted', async () => {
    const grant = grantOf([
      { scope: { chats: [chat, outside] }, capabilities: ['lark.read'] },
      { scope: { chats: [chat] }, capabilities: ['lark.read.doc_titles'] },
    ]);
    const { value, looked } = deps({ grant: () => grant, readDirect: async () => message({ text: `https://x.feishu.cn/docx/${docx}` }, outside) });
    const result = await handlePluginDocTitles(request('om_m'), value);
    expect(result.status).toBe(403);
    expect(result.headers['x-botmux-denied']).toBe('scope');
    expect(looked).toEqual([]);
  });

  it('a message outside the plugin read scope is refused by the read itself', async () => {
    const { value, looked } = deps({ readDirect: async () => message({ text: `https://x.feishu.cn/docx/${docx}` }, outside) });
    expect((await handlePluginDocTitles(request('om_m'), value)).headers['x-botmux-denied']).toBe('scope');
    expect(looked).toEqual([]);
  });
});

describe('what it answers', () => {
  it('reads the message with card content and looks up only the links in it', async () => {
    const card = { header: { title: { content: '周报' } }, elements: [
      { tag: 'markdown', content: `见 [文档](https://x.feishu.cn/docx/${docx})\n和 https://x.feishu.cn/sheets/${sheet}。` },
      { tag: 'button', url: `https://x.feishu.cn/base/${base}?table=tbl1` },
      { tag: 'markdown', content: `https://x.feishu.cn/wiki/${wiki} https://evil.example/docx/${docx}Evil https://x.feishu.cn/docx/${docx}` },
    ] };
    const { value, reads, looked } = deps({ readDirect: async request => { reads.push(request); return message(card); } });
    const result = await handlePluginDocTitles(request('om_m'), value);
    expect(reads).toEqual([expect.objectContaining({
      path: '/open-apis/im/v1/messages/om_m', query: { card_msg_content_type: 'user_card_content' }, consumer: 'plugin:reader' })]);
    expect(looked.map(link => [link.kind, link.token])).toEqual([['docx', docx], ['sheets', sheet], ['base', base], ['wiki', wiki]]);
    expect(result).toMatchObject({ status: 200, body: { code: 0, data: {
      message_id: 'om_m', chat_id: chat, deleted: false, truncated: false,
      links: [
        { kind: 'docx', token: docx, url: `https://x.feishu.cn/docx/${docx}`, title: `title of ${docx}` },
        { kind: 'sheets', token: sheet, title: `title of ${sheet}` },
        { kind: 'base', token: base, title: `title of ${base}` },
        { kind: 'wiki', token: wiki, title: `title of ${wiki}` },
      ] } } });
  });

  it('finds a link written as a markdown link whose label is the URL itself', async () => {
    // How the bot's own cards usually carry a document link.
    const card = { elements: [{ tag: 'markdown', content:
      `研究写好了：[https://x.feishu.cn/docx/${docx}](https://x.feishu.cn/docx/${docx})，另见 (https://x.feishu.cn/wiki/${wiki})` }] };
    const { value, looked } = deps({ readDirect: async () => message(card) });
    const result = await handlePluginDocTitles(request('om_m'), value);
    expect(looked.map(link => [link.kind, link.token, link.url])).toEqual([
      ['docx', docx, `https://x.feishu.cn/docx/${docx}`], ['wiki', wiki, `https://x.feishu.cn/wiki/${wiki}`]]);
    expect(result.body).toMatchObject({ data: { links: [{ token: docx, title: `title of ${docx}` }, { token: wiki }] } });
  });

  it('passes a missing reason through per link', async () => {
    const { value } = deps({ documentTitle: async (_app, link) => ({ ...link, missing: 'forbidden' }) });
    expect((await handlePluginDocTitles(request('om_m'), value)).body).toMatchObject({ data: { links: [{ token: docx, missing: 'forbidden' }] } });
  });

  it('a message without links answers an empty list without a lookup', async () => {
    const { value, looked } = deps({ readDirect: async () => message({ text: 'no links' }) });
    expect((await handlePluginDocTitles(request('om_m'), value)).body).toMatchObject({ code: 0, data: { links: [] } });
    expect(looked).toEqual([]);
  });

  it('a recalled message says so', async () => {
    const { value } = deps({ readDirect: async () => message('This message was recalled', chat, { deleted: true }) });
    expect((await handlePluginDocTitles(request('om_m'), value)).body).toMatchObject({ data: { deleted: true, links: [] } });
  });

  it('marks links past the cap as truncated', async () => {
    const text = Array.from({ length: MAX_TITLED_LINKS + 2 }, (_, i) => `https://x.feishu.cn/docx/Doc${i}Token`).join(' ');
    const { value, looked } = deps({ readDirect: async () => message({ text }) });
    expect((await handlePluginDocTitles(request('om_m'), value)).body).toMatchObject({ data: { truncated: true } });
    expect(looked).toHaveLength(MAX_TITLED_LINKS);
  });

  it('returns the read failure itself when the message cannot be read', async () => {
    const { value, looked } = deps({ readDirect: async () => ok({ code: 230011, msg: 'message recalled or deleted' }) });
    expect((await handlePluginDocTitles(request('om_m'), value)).body).toEqual({ code: 230011, msg: 'message recalled or deleted' });
    const down = deps({ readDirect: async () => ({ kind: 'unreachable' }) });
    expect((await handlePluginDocTitles(request('om_m'), down.value)).status).toBe(502);
    expect(looked).toEqual([]);
  });
});

describe('the tenant lookup behind it', () => {
  /** The bot's real SDK client over a faked shared axios instance. */
  function fakeFeishu(answer: (config: any) => { status: number; data: unknown }) {
    const sdk = (Lark as unknown as { defaultHttpInstance: { request(config: any): Promise<any> } }).defaultHttpInstance;
    const calls: any[] = [];
    vi.spyOn(sdk, 'request').mockImplementation(async (config: any) => {
      if (String(config.url).includes('/auth/v3/')) return { code: 0, tenant_access_token: 't-fixture', expire: 7200 };
      calls.push(config);
      const { status, data } = answer(config);
      if (status >= 300) throw Object.assign(new Error('fail'), { response: { status, data, headers: {} } });
      return data;
    });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code' } as never);
    __testOnly_resetLarkGate();
    return calls;
  }
  const link = (kind: DocumentLink['kind'], tokenValue: string): DocumentLink =>
    ({ kind, token: tokenValue, url: `https://x.feishu.cn/${kind}/${tokenValue}` });
  const context = (ledger: LedgerLine[]) => {
    const built = docTitlesDeps({ ...deps().value, ledger: (_app, line) => { ledger.push(line); } });
    return (item: DocumentLink) => built.documentTitle(appId, item, {
      pluginId: 'reader', reason: 'waiting', budget: { deadlineAt: Date.now() + 5_000 } });
  };

  it('queries sheet and bitable metadata with the bot client, one ledger line per call', async () => {
    const calls = fakeFeishu(config => ({ status: 200, data: { code: 0, data: { metas: [{ title: ` ${config.data.request_docs[0].doc_type} title ` }] } } }));
    const ledger: LedgerLine[] = [];
    const lookup = context(ledger);
    expect(await lookup(link('sheets', sheet))).toMatchObject({ title: 'sheet title' });
    expect(await lookup(link('base', base))).toMatchObject({ title: 'bitable title' });
    expect(calls.map(call => [call.url, call.data.request_docs[0].doc_type]))
      .toEqual([[expect.stringContaining('/open-apis/drive/v1/metas/batch_query'), 'sheet'],
        [expect.stringContaining('/open-apis/drive/v1/metas/batch_query'), 'bitable']]);
    expect(ledger).toEqual([
      expect.objectContaining({ plugin: 'reader', route: 'POST /open-apis/drive/v1/metas/batch_query', status: 200, code: 0 }),
      expect.objectContaining({ route: 'POST /open-apis/drive/v1/metas/batch_query', status: 200 }),
    ]);
  });

  it('reports why there is no title', async () => {
    fakeFeishu(config => {
      if (String(config.url).includes('get_node')) return { status: 400, data: { code: 131006, msg: 'permission denied' } };
      const doc = config.data.request_docs[0].doc_token;
      return { status: 200, data: { code: 0, data: { metas: [], failed_list: [{ token: doc, code: doc === 'Gone' ? 970005 : 970003 }] } } };
    });
    const ledger: LedgerLine[] = [];
    const lookup = context(ledger);
    expect(await lookup(link('wiki', wiki))).toMatchObject({ missing: 'forbidden' });
    expect(await lookup(link('docx', 'Gone'))).toMatchObject({ missing: 'not_found' });
    expect(await lookup(link('docx', docx))).toMatchObject({ missing: 'forbidden' });
    expect(ledger[0]).toMatchObject({ route: 'GET /open-apis/wiki/v2/spaces/get_node', status: 400, code: 131006 });
  });

  it('a network failure or a passed deadline is unavailable', async () => {
    fakeFeishu(() => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); });
    const ledger: LedgerLine[] = [];
    expect(await context(ledger)(link('docx', docx))).toMatchObject({ missing: 'unavailable' });
    const built = docTitlesDeps(deps().value);
    expect(await built.documentTitle(appId, link('docx', docx), { pluginId: 'reader', reason: 'waiting', budget: { deadlineAt: Date.now() - 1 } }))
      .toMatchObject({ missing: 'unavailable' });
  });
});
