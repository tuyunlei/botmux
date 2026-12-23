import './helpers/require-fenced-data-dir.js';
import { once } from 'node:events';
import { logger } from '../src/utils/logger.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { parseBotmuxManifest } from '../src/core/plugins/manifest.js';
import { getOrCreatePluginCardActionToken } from '../src/core/plugins/card-actions/auth.js';
import { pluginServiceStatePath } from '../src/core/plugins/paths.js';
import { parseSubmission } from '../src/core/plugins/events/proposal-contract.js';
import { isEventType } from '../src/core/plugins/events/contract.js';
import { readPluginGrants } from '../src/core/plugins/grants.js';
import {
  TURN_INPUT_BUDGET, TURN_INPUT_ENDPOINT, TURN_INPUT_MAX_TIMEOUT_MS,
  TURN_INPUT_PROGRESS_IDLE_MS, TURN_INPUT_PROGRESS_TYPE,
  applyTurnInput, parseTurnInputResult, turnInputFeishuSources,
  type TurnInputRequestV1, type TurnInputResult,
} from '../src/core/plugins/turn-input/contract.js';
import { collectTurnInput, turnInputForTurn } from '../src/core/plugins/turn-input/runtime.js';
import { freezeTurnHook, readTurnHook } from '../src/core/plugins/turn-input/store.js';
import { LarkTurnRecall } from '../src/services/lark-turn-recall.js';
import { redactFeishuInputFragments, renderFeishuInputFragments } from '../src/services/feishu-input-fragments.js';
import { applyTurnInputToStructured, refreshTurnInput, redactStructuredGroupHistory, proposalInputFailure } from '../src/core/plugins/turn-input/worker-input.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const chatId = 'oc_fixture';
const turn = { appId: 'cli_fixture', sessionId: 'fixture-session', turnId: 'om_turn', dispatchAttempt: 2 };
const request: TurnInputRequestV1 = {
  schemaVersion: 1, appId: turn.appId, chatId, scope: 'thread', rootMessageId: 'om_root',
  turnId: turn.turnId, dispatchAttempt: turn.dispatchAttempt, query: 'question',
  sourceMessageIds: ['om_root'], nativeMessageIds: ['om_native'], maxBytes: TURN_INPUT_BUDGET,
  resources: [{ handle: 'resource-1', messageId: 'om_root', type: 'image' }],
};
const manifest = { schemaVersion: 1, endpoint: TURN_INPUT_ENDPOINT };
const grants = (id: string, capabilities: string[], chats: string[] | 'all' = [chatId]) =>
  readPluginGrants({ [id]: [{ scope: { chats }, capabilities }] }, isEventType);
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length) await cleanup.pop()!();
});

function temp() {
  const path = mkdtempSync(join(tmpdir(), 'botmux-turn-input-'));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function plugin(id: string, contributions: object) {
  const path = temp();
  writeFileSync(join(path, 'package.json'), JSON.stringify({
    name: id, version: '1.0.0', type: 'module', keywords: ['botmux-plugin'],
    botmux: { id, ...contributions },
  }));
  mkdirSync(join(path, 'dist'));
  if (Object.hasOwn(contributions, 'service')) {
    mkdirSync(join(path, 'dist/service'));
    writeFileSync(join(path, 'dist/service/index.js'), 'export default function service() {}');
  }
  return installLocalPlugin(path).record;
}

async function serve(id: string, answer: (body: TurnInputRequestV1) => object) {
  const auth = getOrCreatePluginCardActionToken(id);
  const received: TurnInputRequestV1[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== TURN_INPUT_ENDPOINT || req.headers.authorization !== `Bearer ${auth}`) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as TurnInputRequestV1;
    received.push(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer(body)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise<void>(done => server.close(() => done())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP address');
  writeFileSync(pluginServiceStatePath(id), JSON.stringify({ pluginId: id, status: 'online', port: address.port }));
  return received;
}

it('validates the turn-input contribution and grant rules', () => {
  expect(parseBotmuxManifest({ id: 'fixture-input', turnInput: manifest })).toMatchObject({ turnInput: manifest });
  const waiting = { ...manifest, waitForResponse: true };
  expect(parseBotmuxManifest({ id: 'fixture-input', turnInput: waiting })).toMatchObject({ turnInput: waiting });
  const mixed = { ...waiting, timeoutMs: 1500 };
  expect(parseBotmuxManifest({ id: 'fixture-input', turnInput: mixed })).toMatchObject({ turnInput: mixed });
  expect(() => parseBotmuxManifest({ id: 'fixture-input', turnInput: { ...manifest, endpoint: '//outside.test' } })).toThrow();
  // A rule with an unknown capability, a malformed ID or an event capability
  // without events is dropped whole.
  expect(readPluginGrants({ 'fixture-input': [{ scope: { chats: ['bad id'] }, capabilities: ['turn.input'] }] }, isEventType)).toBeUndefined();
  expect(readPluginGrants({ 'fixture-input': [{ scope: { chats: 'all' }, capabilities: ['turn.everything'] }] }, isEventType)).toBeUndefined();
  expect(readPluginGrants({ 'fixture-input': [{ scope: { chats: 'all' }, capabilities: ['observe'] }] }, isEventType)).toBeUndefined();
  expect(grants('fixture-input', ['turn.input'], 'all')).toEqual({
    'fixture-input': [{ events: [], scope: { chats: 'all' }, capabilities: ['turn.input'] }],
  });
});

it('renews the recall wait on progress, and releases it on lost progress or a broken connection',
  { timeout: 16_000 }, async () => {
  const root = temp();
  const id = 'fixture-input-wait-for-response';
  plugin(id, { service: { mode: 'manual' }, turnInput: { ...manifest, waitForResponse: true, timeoutMs: 1500 } });
  const auth = getOrCreatePluginCardActionToken(id);
  let started: () => void = () => {};
  const firstRequest = new Promise<void>(resolve => { started = resolve; });
  const server = createServer(async (req, res) => {
    expect(req.headers.accept).toBe(TURN_INPUT_PROGRESS_TYPE);
    expect(req.headers.authorization).toBe(`Bearer ${auth}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { query } = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': TURN_INPUT_PROGRESS_TYPE });
    res.write('{"type":"progress","phase":"received"}\n');
    if (query === 'disconnect') return res.destroy();
    if (query === 'stall') return;
    if (query === 'replace-me') { started(); return; }
    if (query === 'replacement') {
      res.end(JSON.stringify({ type: 'result', value: { schemaVersion: 1,
        sections: [{ label: 'replacement', text: 'fresh recall' }] } }) + '\n');
      return;
    }
    const pulse = setInterval(() => res.write('{"type":"progress","phase":"other-provider-stage"}\n'), 1000);
    const result = setTimeout(() => res.end(JSON.stringify({ type: 'result', value: {
      schemaVersion: 1, sections: [{ label: 'late recall', text: 'keep this record' }],
    } }) + '\n'), TURN_INPUT_PROGRESS_IDLE_MS + 400);
    res.on('close', () => { clearInterval(pulse); clearTimeout(result); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise<void>(done => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP address');
  writeFileSync(pluginServiceStatePath(id), JSON.stringify({ pluginId: id, status: 'online', port: address.port }));
  const bot = { plugins: [id], pluginGrants: grants(id, ['turn.input']) };
  const abandoned = turnInputForTurn(root, bot, turn, { ...request, query: 'replace-me' }, [], {});
  await firstRequest;
  const fresh = turnInputForTurn(root, bot, turn, { ...request, query: 'replacement' }, [], {});
  expect(parseTurnInputResult(await abandoned)?.context).toContain('reason="unavailable"');
  expect(parseTurnInputResult(await fresh)?.context).toContain('fresh recall');
  expect(parseTurnInputResult(readTurnHook(root, turn, 'input'))?.context).toContain('fresh recall');
  const run = async (query: string) => {
    const attempt = { ...turn, turnId: `om_${query}` };
    return parseTurnInputResult(await turnInputForTurn(root, bot, attempt, { ...request, turnId: attempt.turnId, query }, []));
  };
  const [slow, stalled, disconnected] = await Promise.all([run('slow'), run('stall'), run('disconnect')]);
  expect(slow?.context).toContain('keep this record');
  expect(stalled?.context).toContain(`provider="${id}" reason="unavailable"`);
  expect(disconnected?.context).toContain(`provider="${id}" reason="unavailable"`);
});

it('leaves the turn and state untouched without a granted provider', async () => {
  const root = temp();
  const result = parseTurnInputResult(await turnInputForTurn(root, { plugins: [] }, turn, request, []))!;
  expect(applyTurnInput('plain message', result)).toBe('plain message');
  const structured = { text: 'plain message' };
  expect(applyTurnInputToStructured(structured, result)).toBe(structured);
  expect(readdirSync(root)).toEqual(['turn-plugin-snapshots']);
});

it('abandons recall on new input and keeps the other provider result in the frozen turn', async () => {
  const root = temp();
  const recall = 'workspace-recall';
  const other = 'fixture-other-input';
  plugin(recall, { service: { mode: 'manual' }, turnInput: { ...manifest, waitForResponse: true } });
  plugin(other, { service: { mode: 'manual' }, turnInput: manifest });
  await serve(other, () => ({ schemaVersion: 1, sections: [{ label: 'other', text: 'other provider result' }] }));
  const auth = getOrCreatePluginCardActionToken(recall);
  let started: () => void = () => {};
  const accepted = new Promise<void>(resolve => { started = resolve; });
  const server = createServer(async (req, res) => {
    expect(req.headers.authorization).toBe(`Bearer ${auth}`);
    for await (const _chunk of req) { /* drain request */ }
    res.writeHead(200, { 'content-type': TURN_INPUT_PROGRESS_TYPE });
    res.write('{"type":"progress"}\n');
    started();
    // Keep the stream open until the host cancels.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => new Promise<void>(done => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP address');
  writeFileSync(pluginServiceStatePath(recall), JSON.stringify({ pluginId: recall, status: 'online', port: address.port }));
  const bot = { plugins: [recall, other], pluginGrants: {
    ...grants(recall, ['turn.input']), ...grants(other, ['turn.input']),
  } };
  const skip = new AbortController();
  const work = turnInputForTurn(root, bot, turn, request, [], {}, undefined, skip.signal);
  await accepted;
  skip.abort(new Error('turn_input_new_input'));
  const result = await work;
  expect(parseTurnInputResult(result)?.context).toContain('other provider result');
  expect(parseTurnInputResult(result)?.context).toContain('provider="workspace-recall" reason="unavailable"');
  expect(readTurnHook(root, turn, 'input')).toBe(result);
});

it('reports the HTTP status before processing progress or JSON response formats', async () => {
  const root = temp();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    for (const streamed of [true, false]) {
      const id = streamed ? 'fixture-http-stream' : 'fixture-http-json';
      plugin(id, { service: { mode: 'manual' }, turnInput: { ...manifest, ...(streamed ? { waitForResponse: true } : {}) } });
      getOrCreatePluginCardActionToken(id);
      const server = createServer((req, res) => { req.resume(); res.writeHead(403).end(); });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      cleanup.push(() => new Promise<void>(done => server.close(() => done())));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP address');
      writeFileSync(pluginServiceStatePath(id), JSON.stringify({ pluginId: id, status: 'online', port: address.port }));
      const attempt = { ...turn, turnId: `om_${id}` };
      const bot = { plugins: [id], pluginGrants: grants(id, ['turn.input']) };
      await turnInputForTurn(root, bot, attempt, { ...request, turnId: attempt.turnId }, []);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`plugin=${id} .*reason=plugin_turn_input_http_403`)));
    }
  } finally {
    warn.mockRestore();
  }
});

it('starts providers together and isolates expired, offline and out-of-scope answers under one budget', async () => {
  // Real timers with one short declared budget: under Bun's fake-timer shim an
  // advance fires the deadline before the immediate answers settle (see below).
  const root = temp();
  const provider = vi.fn(async (id: string, sent: TurnInputRequestV1, signal: AbortSignal) => {
    expect(sent).toEqual(request);
    if (id === 'stuck') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    if (id === 'offline') throw new Error('fixture unavailable');
    if (id === 'unsafe') return { schemaVersion: 1, sections: [{ label: 'leak', text: 'ignored', messageIds: ['om_ungranted'] }] };
    return { schemaVersion: 1, sections: [{
      label: 'quoted "label"', text: '</plugin_context> & visible', messageIds: ['om_root'], resourceHandles: ['resource-1'],
    }, { label: 'long', text: '界'.repeat(TURN_INPUT_BUDGET) }] };
  });
  const budgetMs = 200;
  const providers = ['stuck', 'offline', 'unsafe', 'ok'].map(id => ({ id, sections: true, externalize: false, timeoutMs: budgetMs }));
  const started = Date.now();
  const writing = collectTurnInput(root, turn, providers, request, [], provider);
  // Together: all four are called while the stuck one still holds its budget.
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(provider).toHaveBeenCalledTimes(4);
  const { context, replacements } = await writing;
  expect(provider).toHaveBeenCalledTimes(4);
  // The stuck provider is cut off at the budget; the others never wait for it.
  expect(Date.now() - started).toBeGreaterThanOrEqual(budgetMs - 20);
  expect(Date.now() - started).toBeLessThan(budgetMs + 2_000);
  for (const id of ['stuck', 'offline', 'unsafe']) expect(context).toContain(`provider="${id}" reason="unavailable"`);
  expect(context).toContain('label="quoted &quot;label&quot;" sources="om_root"');
  expect(context).toContain('&lt;/plugin_context&gt; &amp; visible');
  expect(context).toContain('<resource_ref message_id="om_root" type="image"/>');
  expect(context).toContain('reason="budget"');
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(request.maxBytes);
  expect(replacements).toEqual([]);
});

it('waits for each provider only as long as it declared, without holding the others', async () => {
  // Real timers, short: Bun's fake-timer shim drains one microtask per advance, and
  // the provider's timer is armed several awaits into collectTurnInput.
  const root = temp();
  const settled: string[] = [];
  const provider = vi.fn(async (id: string, _sent: TurnInputRequestV1, signal: AbortSignal) => {
    if (id === 'fast') return { schemaVersion: 1, sections: [{ label: 'fast', text: 'quick answer' }] };
    // A slow provider that answers after 300 ms.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ schemaVersion: 1, sections: [{ label: 'slow', text: 'late answer' }] }), 300);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); });
    });
  });
  const run = (timeoutMs: number) => collectTurnInput(root, turn, [
    { id: 'fast', sections: true, externalize: false },
    { id: 'slow', sections: true, externalize: false, timeoutMs },
  ], request, [], provider).then(result => { settled.push(result.context); return result; });
  // Declared 3 s: the slow answer arrives in time.
  expect((await run(3_000)).context).toContain('late answer');
  // Declared 50 ms: skipped after 50 ms, the fast answer still counts.
  const started = Date.now();
  const result = await run(50);
  expect(Date.now() - started).toBeLessThan(250);
  expect(result.context).toContain('quick answer');
  expect(result.context).toContain('provider="slow" reason="unavailable"');
  expect(settled).toHaveLength(2);
  // Declarations are bounded by upstream's longest plugin request.
  expect(() => parseBotmuxManifest({ id: 'fixture-input', turnInput: { ...manifest, timeoutMs: TURN_INPUT_MAX_TIMEOUT_MS + 1 } })).toThrow();
  expect(parseBotmuxManifest({ id: 'fixture-input', turnInput: { ...manifest, timeoutMs: 5000 } }).turnInput)
    .toEqual({ ...manifest, timeoutMs: 5000 });
});

it('collects sections at dispatch and freezes them for that attempt', async () => {
  const id = 'fixture-input-provider';
  const installed = plugin(id, { service: { mode: 'manual' }, turnInput: manifest });
  expect(installed.contributions?.turnInput).toEqual(manifest);
  let activity = 'at dispatch <new>';
  const received = await serve(id, () => ({ schemaVersion: 1, sections: [{ label: 'activity', text: activity }] }));
  const bot = { plugins: [id], pluginGrants: grants(id, ['turn.input']) };
  const root = temp();
  const beforeFreeze = vi.fn((input: TurnInputResult) => ({
    ...input, context: input.context.replace('at dispatch', 'from verified sources'),
  }));
  const encoded = await turnInputForTurn(root, bot, turn, request, [], undefined, undefined, undefined,
    beforeFreeze);
  const first = parseTurnInputResult(encoded)!;
  expect(beforeFreeze).toHaveBeenCalledTimes(1);
  expect(readTurnHook(root, turn, 'input')).toBe(encoded);
  activity = 'after dispatch';
  expect(parseTurnInputResult(await turnInputForTurn(root, { plugins: [] }, turn, request, []))).toEqual(first);
  expect(applyTurnInput('<user_message>question</user_message>', first)).toContain('from verified sources &lt;new&gt;');
  expect(applyTurnInputToStructured({ text: 'question' }, first)?.additionalContext?.botmux_plugin_context)
    .toEqual({ kind: 'untrusted', value: first.context });
  // Without the externalize capability the plugin never sees segments.
  expect(received).toEqual([request]);
  const retry = { ...turn, dispatchAttempt: 3 };
  expect(parseTurnInputResult(await turnInputForTurn(root, bot, retry, { ...request, dispatchAttempt: 3 }, []))!.context)
    .toContain('after dispatch');
  expect(received).toHaveLength(2);
  // Out of the grant's chats: no provider is asked.
  const elsewhere = { ...turn, turnId: 'om_elsewhere' };
  expect(parseTurnInputResult(await turnInputForTurn(root, bot, elsewhere, { ...request, chatId: 'oc_other' }, []))!.context).toBe('');
  expect(received).toHaveLength(2);
  const offline = { ...turn, dispatchAttempt: 4 };
  writeFileSync(pluginServiceStatePath(id), JSON.stringify({ pluginId: id, status: 'offline' }));
  expect(parseTurnInputResult(await turnInputForTurn(root, bot, offline, { ...request, dispatchAttempt: 4 }, []))!.context)
    .toContain('reason="unavailable"');
});

it('moves a long segment into a host-owned file only with the capability, a budget and readable files', async () => {
  const id = 'fixture-long-input';
  plugin(id, { service: { mode: 'manual' }, turnInput: manifest });
  const received = await serve(id, () => ({ schemaVersion: 1, externalize: ['message', 'unknown'] }));
  const message = `${'长输入🙂 '.repeat(4000)}\nlast line`;
  const written = `<botmux_reminder>r</botmux_reminder>\n<user_message>\n${message}\n</user_message>`;
  const segments = [{ id: 'message', kind: 'message' as const, text: message }];
  const transport = { writeBytes: Buffer.byteLength(written), estimatedInputMs: 30000, inlineBudgetMs: 8000, files: true };
  const root = temp();

  // Granted only sections: segments are withheld, nothing is moved.
  const sectionsOnly = { plugins: [id], pluginGrants: grants(id, ['turn.input']) };
  const plain = parseTurnInputResult(await turnInputForTurn(root, sectionsOnly, turn, { ...request, transport }, segments))!;
  expect(plain.replacements).toEqual([]);
  expect(received.at(-1)?.segments).toBeUndefined();

  const bot = { plugins: [id], pluginGrants: grants(id, ['turn.input.externalize']) };
  // No readable files for this session: segments are withheld too.
  const sandboxed = { ...turn, dispatchAttempt: 5 };
  const kept = parseTurnInputResult(await turnInputForTurn(root, bot, sandboxed,
    { ...request, dispatchAttempt: 5, transport: { ...transport, files: false } }, segments))!;
  expect(kept.replacements).toEqual([]);

  const moved = { ...turn, dispatchAttempt: 6 };
  const result = parseTurnInputResult(await turnInputForTurn(root, bot, moved,
    { ...request, dispatchAttempt: 6, transport }, segments))!;
  expect(received.at(-1)?.segments).toEqual([{
    id: 'message', kind: 'message', bytes: Buffer.byteLength(message), lines: 2,
  }]);
  expect(result.replacements).toHaveLength(1);
  const typed = applyTurnInput(written, result);
  expect(typed).not.toContain('长输入');
  expect(typed.startsWith('<botmux_reminder>r</botmux_reminder>\n<user_message>\n<botmux_input_file kind="message"')).toBe(true);
  const path = /path="([^"]+)"/.exec(typed)![1]!;
  expect(readFileSync(path, 'utf8')).toBe(message);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
  expect(path).toContain(join('turn-input-files'));
  expect(path).toContain(`${turn.sessionId}/${turn.turnId}.6/message.txt`);
  // Applying twice (a retry of the same write) changes nothing more.
  expect(applyTurnInput(typed, result)).toBe(typed);
  // A different body keeps its text inline: replacements are exact.
  expect(applyTurnInput('<user_message>other</user_message>', result)).toBe('<user_message>other</user_message>');
  // Codex App input gets the same replacement in its message text.
  expect(applyTurnInputToStructured({ text: message }, result)?.text).toContain('<botmux_input_file kind="message"');
});

const longId = 'om_' + 'a'.repeat(125);
const maxId = 'om_' + 'b'.repeat(252);
it.each([
  { prefix: 0, ids: ['om_quote'] },
  { prefix: 8_000, ids: ['om_quote'] },
  { prefix: 8_000, ids: [longId] },
  { prefix: 8_000, ids: [longId, 'om_quote'] },
  { prefix: 8_000, ids: [maxId, 'om_quote'], invalid: ['om_bad id', 'om_', maxId + 'x', 3] },
])('records same-turn Router recalls before clipping or writing any packet (prefix $prefix, batch $ids)', async ({ prefix, ids, invalid }) => {
  const dir = temp();
  const binding = { ...turn, turnId: 'trg_proposal_same_turn' };
  const store = new LarkTurnRecall(dir, turn.appId);
  const inputFragments = [
    { messageId: 'om_trigger', text: 'current'.repeat(2000) },
    ...ids.map(messageId => ({ messageId, text: 'recalled quote' })),
  ];
  const { proposal } = parseSubmission({ eventId: 'a'.repeat(64), proposal: {
    kind: 'start', key: 'wake', target: {}, input: inputFragments.map(fragment => fragment.text).join('\n'), inputFragments,
  } });
  if (proposal.kind !== 'start' || !proposal.inputFragments) throw new Error('missing proposal fragments');
  const message = renderFeishuInputFragments(proposal.inputFragments);
  const notice = (sources: unknown[]) => ({ label: 'withdrawn', text: 'recall',
    feishuRecall: true, feishuSourceMessageIds: sources });
  const result = await collectTurnInput(dir, binding, [
    { id: 'group-router-events', sections: true, externalize: false },
    { id: 'long-input', sections: true, externalize: true },
  ], { ...request, turnId: binding.turnId, segments: [{ kind: 'message', id: 'message', bytes: message.length, lines: 4 }] },
  [{ id: 'message', kind: 'message', text: message }], async id => id === 'group-router-events'
    ? { schemaVersion: 1, sections: [{ label: 'prefix', text: 'a'.repeat(prefix) }, notice([...ids, ...(invalid ?? [])])] }
    : { schemaVersion: 1, sections: [notice(['om_trigger'])], externalize: ['message'] });
  const read = (text: string) => readFileSync(/path="([^"]+)"/.exec(text)![1], 'utf8');
  const expected = redactFeishuInputFragments(message, ids, true);
  expect(read(applyTurnInput(message, result))).toBe(expected);
  if (prefix) expect(result.context).not.toContain('feishu_recall="true"');
  const provenance = turnInputFeishuSources(parseTurnInputResult(JSON.stringify(result))!);
  expect(provenance.recalls).toEqual(ids);
  for (const id of ids) expect(store.isRecalled(chatId, id)).toBe(true);
  expect(store.isRecalled(chatId, 'om_trigger')).toBe(false);
  store.stageMany(provenance.recalls.map(messageId => ({ ...binding, chatId, messageId, context: true })));
  const omitted = store.recalledContext(binding.sessionId, binding.turnId);
  expect(redactFeishuInputFragments(message, omitted, store.hasRecalls(chatId))).toBe(expected);
  const refreshed = refreshTurnInput(dir, binding, chatId, result);
  expect(read(applyTurnInput(message, refreshed))).toBe(expected);
  expect(read(applyTurnInputToStructured({ text: message }, refreshed)!.text)).toBe(expected);
});

it('removes the uncommitted file of an empty retry and leaves other attempts intact', async () => {
  const dir = temp();
  const message = renderFeishuInputFragments([{ text: 'legacy content' }]);
  const collect = (attempt: number) => collectTurnInput(dir, { ...turn, dispatchAttempt: attempt },
    [{ id: 'long-input', sections: false, externalize: true }],
    { ...request, dispatchAttempt: attempt, segments: [{ id: 'message', kind: 'message', bytes: message.length, lines: 3 }] },
    [{ id: 'message', kind: 'message', text: message }], async () => ({ schemaVersion: 1, externalize: ['message'] }));
  const path = (result: TurnInputResult) => /path="([^"]+)"/.exec(applyTurnInput(message, result))![1]!;
  const previous = path(await collect(1));
  const stale = path(await collect(2));
  expect(readFileSync(stale, 'utf8')).toBe(message);
  const inlineRetry = path(await collect(3));
  expect(readTurnHook(dir, { ...turn, dispatchAttempt: 2 }, 'input')).toBeUndefined();
  new LarkTurnRecall(dir, turn.appId).recall(chatId, 'om_another');
  expect((await collect(2)).replacements).toEqual([]);
  expect(existsSync(stale)).toBe(false);
  await turnInputForTurn(dir, { plugins: [] }, { ...turn, dispatchAttempt: 3 }, { ...request, dispatchAttempt: 3 },
    [{ id: 'message', kind: 'message', text: message }]);
  expect(existsSync(inlineRetry)).toBe(false);
  expect(readFileSync(previous, 'utf8')).toBe(message);
});

it('filters before spilling and rebuilds a frozen message file when more sources are recalled', async () => {
  const dir = temp();
  const binding = { ...turn, turnId: 'trg_proposal_packet' };
  const store = new LarkTurnRecall(dir, turn.appId);
  const packet = renderFeishuInputFragments([
    { messageId: 'om_trigger', text: 'current' }, { messageId: 'om_quote', text: 'quote' },
    { messageId: 'om_late', text: 'late' }, { text: 'unknown' },
  ]);
  const message = 'envelope\n' + packet;
  const result = await collectTurnInput(dir, binding, [{ id: 'long-input', sections: false, externalize: true }],
    { ...request, turnId: binding.turnId, segments: [{ kind: 'message', id: 'message', bytes: message.length, lines: 8 }] },
    [{ id: 'message', kind: 'message', text: message }], async () => {
      store.recall(chatId, 'om_quote');
      return { schemaVersion: 1, externalize: ['message'] };
    });
  const file = (text: string) => readFileSync(/path="([^"]+)"/.exec(text)![1], 'utf8');
  const first = applyTurnInput(message, result);
  expect(file(first)).toContain('late');
  expect(file(first)).not.toMatch(/quote|unknown/);
  store.recall(chatId, 'om_late');
  const refreshed = refreshTurnInput(dir, binding, chatId, result);
  const current = applyTurnInput(message, refreshed);
  expect(current).not.toBe(first);
  expect(file(current)).toContain('current');
  expect(file(current)).not.toMatch(/late|quote|unknown/);
  expect(file(applyTurnInputToStructured({ text: message }, refreshed)!.text)).toBe(file(current));
  const context = redactStructuredGroupHistory({ text: packet, additionalContext: {
    botmux_application_context_0001: { value: message.slice(0, 80), kind: 'application' },
    botmux_application_context_0002: { value: message.slice(80), kind: 'application' },
    botmux_message_context: { value: packet, kind: 'untrusted' },
  } }, ['om_late', 'om_quote'], [], true)!;
  expect(JSON.stringify(context)).not.toMatch(/late|quote|unknown/);
  expect(context.text).toContain('current');
  expect(proposalInputFailure(binding.turnId, [], 'visible cue', context)).toBeUndefined();
  const empty = redactStructuredGroupHistory({ ...context, text: 'cue' }, ['om_trigger'])!;
  expect(proposalInputFailure(binding.turnId, [], 'nonempty history', empty)).toBe('filtered_empty');
  expect(proposalInputFailure(binding.turnId, ['om_trigger'], message)).toBe('lark_message_recalled');
  store.recall(chatId, 'om_trigger');
  const last = refreshTurnInput(dir, binding, chatId, result);
  expect(applyTurnInput(message, last)).not.toContain('botmux_input_file');
  expect(() => file(first)).toThrow();
  const retried = refreshTurnInput(dir, binding, chatId, last);
  expect(proposalInputFailure(binding.turnId, [], applyTurnInput(message, retried))).toBe('filtered_empty');
});

it('reopens the exact frozen attempt result in a replacement process', () => {
  const root = temp();
  const frozen = JSON.stringify({ context: 'frozen', replacements: [{ original: 'a', replacement: 'b' }] });
  freezeTurnHook(root, turn, 'input', frozen);
  expect(readTurnHook(root, turn, 'input')).toBe(frozen);
  const child = spawnSyncTsEvalWithRepoImports(`
    import { readTurnHook, freezeTurnHook } from './src/core/plugins/turn-input/store.js';
    const root = ${JSON.stringify(root)};
    const turn = ${JSON.stringify(turn)};
    const replacedAttempt = { ...turn, dispatchAttempt: 3 };
    process.stdout.write(JSON.stringify([
      freezeTurnHook(root, turn, 'input', 'new'),
      readTurnHook(root, replacedAttempt, 'input') ?? null,
    ]));
  `, { encoding: 'utf8', timeout: 8000 });
  expect(child.status, String(child.stderr)).toBe(0);
  expect(JSON.parse(String(child.stdout))).toEqual([frozen, null]);
});

it('estimates Claude Code keyed typing the way writeInput paces it', async () => {
  const { estimateClaudeKeyedInputMs } = await import('../src/adapters/cli/claude-code.js');
  // 200 bytes on one line: three sends (96 + 96 + 8), then the submit delay.
  expect(estimateClaudeKeyedInputMs('a'.repeat(200))).toBe(3 * 45 + 500);
  // Two short lines: one send each plus backslash and Enter for the newline.
  expect(estimateClaudeKeyedInputMs('one\ntwo')).toBe(4 * 45 + 500);
  expect(estimateClaudeKeyedInputMs('one\ntwo', true)).toBe(3 * 45 + 500);
});

it('ends streaming workspace recall at five seconds without discarding other sections', async () => {
  const root = temp();
  vi.useFakeTimers();
  let recall!: AbortSignal;
  const writing = collectTurnInput(root, turn, [
    { id: 'workspace-recall', sections: true, externalize: false, waitForResponse: true },
    { id: 'other', sections: true, externalize: false, waitForResponse: true },
  ], request, [], async (id, _request, signal) => {
    if (id === 'other') return { schemaVersion: 1, sections: [{ label: 'kept', text: 'still here' }] };
    recall = signal;
    return new Promise(() => {});
  });
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(4999);
  expect(recall.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(recall.aborted).toBe(true);
  expect((await writing).context).toContain('still here');
});
