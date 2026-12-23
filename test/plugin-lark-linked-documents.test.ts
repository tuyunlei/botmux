import './helpers/require-fenced-data-dir.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { readPluginGrants } from '../src/core/plugins/grants.js';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { readLarkReadsContribution } from '../src/core/plugins/lark/contract.js';
import { handlePluginLarkRead, writeHostApiResult, type HostApiDeps, type RawRead } from '../src/core/plugins/lark/host-api.js';
import { matchLarkReadRoute } from '../src/im/lark/transport/hooks.js';

const prefix = '/api/plugins/lark/v1/open-apis';
const app = 'cli_fixture';
const chat = 'oc_scope';
const headers = {
  authorization: 'Bearer mirror-fixture', 'x-botmux-plugin': 'feishu-mirror',
  'x-lark-app-id': app, 'x-botmux-read-reason': 'repair',
};
const node = '/wiki/v2/spaces/get_node';
const doc = '/docx/v1/documents/Plan';
const raw = doc + '/raw_content';
const via = '/docx/v1/documents/Resolved';
const post = 'botmux_source_message_id=om_post';
const card = 'botmux_source_message_id=om_card';
const fromWiki = card + '&botmux_source_wiki_token=Home';
const response = (data: unknown): RawRead => {
  const body = { code: 0, data };
  return { kind: 'response', response: { status: 200, headers: {}, body, raw: Buffer.from(JSON.stringify(body)) } };
};
const message = (message_id: string, msg_type: string, content: unknown) => ({
  message_id, msg_type, chat_id: chat, deleted: false, body: { content: JSON.stringify(content) },
});
const grants = (caps = ['lark.read', 'lark.read.documents'], scope: object = { chats: [chat] }) =>
  readPluginGrants({ reader: [{ scope, capabilities: caps }] }, isEventType)!.reader!;

function fixture() {
  // Same message shapes and wire paths as rust/tests/enrichment.rs.
  const source = message('om_post', 'post', { zh_cn: { content: [[
    { tag: 'img', image_key: 'inline' }, { tag: 'a', text: '计划', href: 'https://docs.feishu.cn/docx/Plan' },
  ]] } });
  const wiki = message('om_card', 'interactive', { json_card: JSON.stringify({ body: { elements: [
    { tag: 'markdown', content: 'https://docs.feishu.cn/wiki/Home' },
  ] } }) });
  const target = { obj_type: 'docx', obj_token: 'Resolved', node_token: 'Home' };
  const direct = vi.fn<HostApiDeps['readDirect']>(async req => {
    switch (req.path.slice('/open-apis'.length)) {
      case '/im/v1/messages/om_post': return response({ items: [source] });
      case '/im/v1/messages/om_card': return response({ items: [wiki] });
      case node: return response({ node: target });
      case doc: return response({ document: { title: '计划', document_id: 'Plan' } });
      case via: return response({ document: { title: '首页' } });
      case raw: case via + '/raw_content': return response({ content: '文档正文' });
      default: throw new Error('unexpected direct request');
    }
  });
  const deps: HostApiDeps = {
    servesApp: id => id === app, tokenMatches: (_, token) => token === 'mirror-fixture',
    grant: () => grants(), chatOfMessage: vi.fn(async () => chat),
    documentSource: { brand: () => 'feishu', isRecalled: () => false },
    readDirect: direct, ledger: vi.fn(), servingPlugin: vi.fn(() => 'other'), route: vi.fn(), reportDirect: vi.fn(),
  };
  const get = (path: string, extra = {}, method = 'GET') =>
    handlePluginLarkRead({ url: prefix + path, method, headers: { ...headers, ...extra } }, deps);
  return { deps, get, source, wiki, target, direct };
}

it('serves the mirror over HTTP and sends only verified Feishu queries on the direct transport', async () => {
  const { deps, direct } = fixture();
  const server = createServer((req, res) => {
    void handlePluginLarkRead(req, deps).then(result => writeHostApiResult(res, result));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + prefix;
    for (const [path, expected] of [
      [doc + '?' + post, { document: { title: '计划', document_id: 'Plan' } }],
      [raw + '?' + post, { content: '文档正文' }],
      [node + '?token=Home&' + card, { node: { obj_type: 'docx', obj_token: 'Resolved', node_token: 'Home' } }],
      [via + '?' + fromWiki, { document: { title: '首页' } }],
      [via + '/raw_content?' + fromWiki, { content: '文档正文' }],
    ] as const) {
      const result = await fetch(base + path, { headers });
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ code: 0, data: expected });
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  expect(deps.servingPlugin).not.toHaveBeenCalled();
  expect(deps.route).not.toHaveBeenCalled();
  expect(deps.reportDirect).not.toHaveBeenCalled();
  expect(deps.ledger).toHaveBeenCalledTimes(direct.mock.calls.length);
  for (const [req, options] of direct.mock.calls) {
    expect(options).toMatchObject({ waiting: false, stream: false });
    expect(req.appId).toBe(app);
    expect(req.consumer).toBe('plugin:feishu-mirror');
    const expected = req.path.includes('/im/') ? 'card_msg_content_type=user_card_content'
      : req.path.includes('/wiki/') ? 'token=Home' : '';
    expect(req.search).toBe(expected);
    expect(req.query).toEqual(Object.fromEntries(new URLSearchParams(expected)));
  }
});

it('also accepts another explicitly authorized plugin and a linked token containing underscores and hyphens', async () => {
  const { get, source, direct } = fixture();
  source.body.content = JSON.stringify({ text: '[title](https://docs.feishu.cn/docx/Plan_v-2?from=chat)' });
  const read = direct.getMockImplementation()!;
  direct.mockImplementation((req, opts) => req.path.endsWith('/Plan_v-2')
    ? Promise.resolve(response({ document: { title: '新版' } })) : read(req, opts));
  expect((await get('/docx/v1/documents/Plan_v-2?' + post, { 'x-botmux-plugin': 'reader' })).status).toBe(200);
});

it.each(['（%s）', '【%s】', '［%s］', '｛%s｝', '〔%s〕', '%s、', '「%s」', '“%s”', '‘%s’', '%s！', '%s。', '%s，', '%s；', '%s：', '%s？'])(
  'accepts exact Docx and Wiki links at Chinese punctuation boundaries %s', async wrapper => {
    const { get, source, wiki } = fixture();
    const text = (path: string) => wrapper.replace('%s', 'https://docs.feishu.cn/' + path) + '请查收';
    source.body.content = JSON.stringify({ text: text('docx/Plan') });
    wiki.body.content = JSON.stringify({ json_card: JSON.stringify({ content: text('wiki/Home') }) });
    expect((await get(raw + '?' + post)).status).toBe(200);
    expect((await get(node + '?token=Home&' + card)).status).toBe(200);
    expect((await get(via + '?' + fromWiki)).status).toBe(200);
    source.body.content = JSON.stringify({ text: text('docx/PlanOther') });
    expect((await get(raw + '?' + post)).status).toBe(403);
  });

it('rejects the unbound mirror requests, non-GETs, ambiguous bindings and arbitrary routes before any read', async () => {
  const { get, direct } = fixture();
  for (const path of [
    doc, raw, node + '?token=Home', doc + '?chat_id=oc_scope', raw + '?' + post + '&' + post,
    raw + '?' + post + '&chat_id=oc_scope', raw + '?botmux_source_message_id=oc_scope',
    raw + '?' + post + '&botmux_source_wiki_token=', node + '?' + card, node + '?token=Home&token=Bad&' + card,
    node + '?token=Home&obj_type=docx&' + card, doc + '/blocks?' + post, doc + '/raw_content/extra?' + post,
    doc + '/../../documents/Plan?' + post, '/docx/v1/documents/Plan%2Fraw_content?' + post,
    '/drive/v1/metas/batch_query?' + post, '/wiki/v2/spaces/list?' + card,
  ]) expect((await get(path)).status, path).toBe(403);
  for (const method of ['POST', 'HEAD', 'PATCH', 'PUT', 'DELETE']) {
    expect((await get(raw + '?' + post, {}, method)).status).toBe(403);
  }
  for (const extra of [{ range: 'bytes=0-10' }, { 'x-lark-app-id': 'cli_other' }, { authorization: 'Bearer wrong' }]) {
    expect((await get(raw + '?' + post, extra)).status).toBe(403);
  }
  expect(direct).not.toHaveBeenCalled();
});

it('requires both grants in the same chat and the app serving the actual source', async () => {
  const { deps, get, direct } = fixture();
  deps.servesApp = () => true;
  for (const grant of [grants(['lark.read', 'lark.read.doc_titles', 'lark.read.serve']),
    grants(['lark.read.documents']), grants(undefined, { chats: 'all', exceptChats: [chat] }),
    [...grants(['lark.read']), ...grants(['lark.read.documents'], { chats: ['oc_elsewhere'] })],
  ]) {
    deps.grant = id => id === app ? grant : undefined;
    expect((await get(raw + '?' + post)).status).toBe(403);
    expect((await get(raw + '?' + post, { 'x-lark-app-id': 'cli_other' })).status).toBe(403);
  }
  expect(direct.mock.calls.every(([r]) => r.appId === app && r.path.includes('/im/'))).toBe(true);
});

it('rejects recalled, ambiguous, unknown or unlinked sources without exposing any message bytes', async () => {
  const { deps, get, source, direct } = fixture();
  const hidden = { value: 'https://docs.feishu.cn/docx/Plan' };
  for (const items of [
    [], [source, source], [{ ...source, message_id: 'om_wrong' }], [{ ...source, deleted: true }],
    [{ ...source, deleted: undefined }], [{ ...source, chat_id: 'oc_elsewhere' }], [{ ...source, chat_id: '' }],
    ...['https://docs.feishu.cn/docx/Plan2', 'https://docs.feishu.cn.example.org/docx/Plan',
      'https://docs.feishu.cn/docx/other/../Plan', 'https://docs.feishu.cn/wiki/Plan',
      'https://docs.feishu.cn/docx/Plan/other', 'https://docs.feishu.cn/docx/%50lan']
      .map(text => [message('om_post', 'text', { text })]),
    [message('om_post', 'interactive', { actions: [{ text: hidden.value }] })],
    [message('om_post', 'merge_forward', { items: [{ text: hidden.value }] })],
  ]) {
    direct.mockResolvedValueOnce(response({ items }));
    const result = await get(raw + '?' + post);
    expect(result.status).toBe(403);
    expect(result.raw).toBeUndefined();
    expect(result.body).toEqual({ code: -1, msg: 'read_denied:scope' });
  }
  deps.documentSource!.isRecalled = (id, room, mid) => id === app && room === chat && mid === 'om_post';
  expect((await get(doc + '?' + post)).status).toBe(403);
  expect(direct.mock.calls.every(([r]) => r.path.includes('/im/'))).toBe(true);
});

it('proves each Wiki to Docx mapping from the named source and the same app', async () => {
  const { get, direct, target } = fixture();
  expect((await get(node + '?token=Other&' + card)).status).toBe(403);
  expect((await get(via + '?' + card)).status).toBe(403);
  expect((await get(via + '?' + post + '&botmux_source_wiki_token=Home')).status).toBe(403);
  expect(direct.mock.calls.every(([r]) => r.path.includes('/im/'))).toBe(true);
  for (const change of [{ obj_type: 'sheet' }, { obj_token: 'Other' }, { node_token: 'Other' }]) {
    const original = { ...target };
    Object.assign(target, change);
    expect((await get(via + '/raw_content?' + fromWiki)).status).toBe(403);
    Object.assign(target, original);
  }
  expect(direct.mock.calls.some(([r]) => r.path.includes('/docx/'))).toBe(false);
});

it.each(['recall', 'edit', 'grant', 'app'])('withholds a document when %s changes during a read', async change => {
  const { get, direct, source, deps } = fixture();
  const read = direct.getMockImplementation()!;
  direct.mockImplementation(async (req, opts) => {
    const result = await read(req, opts);
    if (req.path.endsWith('/raw_content')) {
      if (change === 'recall') deps.documentSource!.isRecalled = () => true;
      if (change === 'edit') source.body.content = '{}';
      if (change === 'grant') deps.grant = () => undefined;
      if (change === 'app') deps.servesApp = () => false;
    }
    return result;
  });
  const result = await get(raw + '?' + post);
  expect(result.status).toBe(403);
  expect(JSON.stringify(result)).not.toContain('文档正文');
  expect(result.raw).toBeUndefined();
});

it('preserves background throttling without disclosing a failed proof or consulting the read server', async () => {
  const { direct, get } = fixture();
  direct.mockResolvedValueOnce({ kind: 'throttled', retryAfterS: 3 });
  expect(await get(raw + '?' + post)).toMatchObject({ status: 429, headers: { 'x-botmux-throttled': '1', 'retry-after': '3' } });
  direct.mockResolvedValueOnce({ kind: 'response', response: { status: 400, headers: {}, body: { code: 99991400 } } });
  expect((await get(raw + '?' + post)).status).toBe(429);
  direct.mockResolvedValueOnce({ kind: 'response', response: { status: 503, headers: {}, body: {}, raw: Buffer.from('hidden') } });
  const result = await get(raw + '?' + post);
  expect(result.status).toBe(503);
  expect(result.raw).toBeUndefined();
});

it('rejects mismatched or incomplete upstream documents and preserves Feishu refusals', async () => {
  const { direct, get, source } = fixture();
  const fetchDoc = (path: string, result: RawRead) => {
    direct.mockResolvedValueOnce(response({ items: [source] })).mockResolvedValueOnce(result);
    return get(path + '?' + post);
  };
  expect((await fetchDoc(doc, response({ document: { document_id: 'Other' } }))).status).toBe(403);
  expect((await fetchDoc(raw, response({}))).status).toBe(403);
  const refusal = { status: 403, headers: {}, body: { code: 1770032, msg: 'forbidden' } };
  expect(await fetchDoc(raw, { kind: 'response', response: refusal })).toEqual(refusal);
});

it('keeps document routes out of the general read server and CLI relay allowlist', () => {
  for (const path of [doc, raw, node]) expect(matchLarkReadRoute('/open-apis' + path)).toBeUndefined();
  expect(() => readLarkReadsContribution({ schemaVersion: 1, basePath: '/mirror',
    routes: ['GET /open-apis/docx/v1/documents/{document_id}/raw_content'] })).toThrow();
});
