/**
 * Only the daemon that serves a bot writes its event journal. Other processes
 * (`botmux send`, the dashboard) hand host events to that daemon over IPC.
 */
import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { observeChats } from './helpers/plugin-grant.js';

const { state, ipc } = vi.hoisted(() => ({
  state: { config: {} as Record<string, unknown>, daemon: null as null | { larkAppId: string; ipcPort: number } },
  ipc: { calls: [] as Array<{ port: number; path: string; body: unknown }>, status: 200 },
}));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBot: () => ({ config: state.config }),
}));
vi.mock('../src/utils/daemon-discovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/daemon-discovery.js')>(),
  findOnlineDaemon: () => state.daemon,
}));
vi.mock('../src/core/daemon-ipc-auth.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/daemon-ipc-auth.js')>(),
  fetchDaemonIpc: async (port: number, path: string, init: RequestInit) => {
    ipc.calls.push({ port, path, body: JSON.parse(String(init.body)) });
    return new Response('{}', { status: ipc.status });
  },
}));

import { HOST_DELIVERY_EVENT } from '../src/core/plugins/events/contract.js';
import { buildHostEvent, parseHostEventRequest } from '../src/core/plugins/events/host-events.js';
import { publishDeliveryConfirmed, publishTurnLifecycle } from '../src/core/plugins/events/lifecycle.js';
import { acceptHostEventRequest, claimEventJournal, errorSummary, HOST_EVENT_ROUTE, ownedEventJournal, releaseEventJournal } from '../src/core/plugins/events/publisher.js';
import { logger } from '../src/utils/logger.js';

const appId = 'cli_fixture';
const chatId = 'oc_fixture_chat';
let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-host-forward-'));
  state.config = { pluginGrants: { 'fixture-plugin': observeChats([HOST_DELIVERY_EVENT], [chatId]) } };
  state.daemon = { larkAppId: appId, ipcPort: 47123 };
  ipc.calls = [];
  ipc.status = 200;
});
afterEach(() => {
  releaseEventJournal(appId);
  rmSync(dataDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('forwards a receipt from a process that does not own the journal to the owning daemon', async () => {
  const correlation = { sessionId: 'fixture-session', turnId: 'om_source' };
  const delivery = { appId, chatId, operation: 'send' as const, messageId: 'om_out',
    correlation, content: 'the final reply', revision: '1234' };
  await publishDeliveryConfirmed(delivery);
  expect(ipc.calls).toEqual([{
    port: 47123, path: HOST_EVENT_ROUTE,
    body: { op: 'delivery', ...delivery },
  }]);
  expect(readdirSync(dataDir)).toEqual([]);
  const parsed = parseHostEventRequest(ipc.calls[0]?.body);
  if (parsed?.op !== 'delivery') throw new Error('expected a delivery receipt');
  expect(buildHostEvent(parsed, () => undefined).data).toMatchObject({ content: delivery.content, revision: delivery.revision });
});

it('does not contact the daemon when no plugin is granted the event', async () => {
  state.config = {};
  await publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_out' });
  publishTurnLifecycle({ larkAppId: appId, chatId, session: { sessionId: 'fixture-session' } }, 'admitted', { turnId: 'om_source' });
  expect(ipc.calls).toEqual([]);
});

it('keeps the observation origin outside the routing slot on the forwarded IPC request', async () => {
  const publicationOrigin = { chatId, sessionId: 'fixture-session', turnId: 'om_source' };
  await publishDeliveryConfirmed({
    appId, chatId: 'oc_other', operation: 'send', messageId: 'om_detour', publicationOrigin,
  });
  const request = ipc.calls[0]?.body;
  expect(request).toEqual({
    op: 'delivery', operation: 'send', appId, chatId: 'oc_other', messageId: 'om_detour', publicationOrigin,
  });
  expect(request).not.toHaveProperty('correlation');
  const parsed = parseHostEventRequest(request);
  if (parsed?.op !== 'delivery') throw new Error('expected the host to parse the forwarded receipt');
  const event = buildHostEvent(parsed, () => undefined);
  expect(event.correlation).toBeUndefined();
  expect(event.data).not.toHaveProperty('publicationOrigin');
  claimEventJournal(appId, dataDir);
  expect(acceptHostEventRequest(request).status).toBe(200);
  expect(ownedEventJournal(appId).confirmedSender('oc_other', 'om_detour')).toBeUndefined();
});

it('logs a lost receipt with its cause instead of swallowing it', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  state.daemon = null;
  await expect(publishDeliveryConfirmed({ appId, chatId, operation: 'send', messageId: 'om_out' })).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(
    /coverage_gap reason=host_forward_failed total=\d+ error="event_journal_owner_offline"/));
});

it('accepts forwarded events only in the owning daemon and only in a known shape', () => {
  const request = { op: 'delivery', appId, chatId, operation: 'send', messageId: 'om_out' };
  expect(acceptHostEventRequest(request)).toEqual({ status: 409, body: { ok: false, error: 'event_journal_not_owned' } });
  claimEventJournal(appId, dataDir);
  for (const invalid of [
    null, { ...request, op: 'unknown' }, { ...request, operation: 'delete' }, { ...request, messageId: '' },
    { ...request, correlation: { dispatchAttempt: -1 } },
    { ...request, content: 'text without a revision' },
    { ...request, content: { text: 'unexpected object' }, revision: '1234' },
    { ...request, content: '\\'.repeat(52_000), revision: '1234' },
    { op: 'turn', appId, stage: 'toString', sessionId: 's', turnId: 't', scope: { kind: 'unresolved' } },
    { op: 'webhook', appId, fingerprint: 'f', event: { source: { kind: 'webhook', appId: 'cli_other' } } },
  ]) expect(acceptHostEventRequest(invalid).status).toBe(400);
  expect(acceptHostEventRequest(request)).toEqual({ status: 200, body: { ok: true } });
});

it('names the cause of a journal error without quoting provider content', () => {
  let parse: unknown;
  try { JSON.parse('{"text":"private words"'); } catch (error) { parse = error; }
  expect(errorSummary(parse)).toBe('"SyntaxError"');
  expect(errorSummary(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' })))
    .toBe('"ERR_SQLITE_ERROR: database is locked"');
  expect(errorSummary(new Error('event_journal_owner_rejected status=503'))).toBe('"event_journal_owner_rejected status=503"');
  expect(errorSummary('not an error')).toBe('"unknown"');
});
