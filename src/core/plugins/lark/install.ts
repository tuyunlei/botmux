/**
 * Assembly of the plugin Feishu hooks: which process registers what on the
 * transport (`src/im/lark/transport/hooks.ts`). The daemon calls
 * `installPluginLarkReads` once at startup; the CLI calls
 * `installCliLarkRelay` before it reads or writes Feishu.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  emitLarkExchange, onLarkExchange, setLarkReadRouter, type LarkExchange, type LarkGet, type LarkResponse,
} from '../../../im/lark/transport/hooks.js';
import { getBotClient } from '../../../bot-registry.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistryReadOnly } from '../../../services/plugin-registry-store.js';
import { findOnlineDaemon } from '../../../utils/daemon-discovery.js';
import { fetchDaemonIpc } from '../../daemon-ipc-auth.js';
import { loopbackFetch } from '../../loopback-fetch.js';
import { resolveEffectivePluginIds } from '../effective.js';
import { readPluginServiceState } from '../service-manager.js';
import { HOST_GAP_EVENT } from '../events/contract.js';
import { resolveEventObservers } from '../events/grants.js';
import { pluginEventPolicy } from '../events/policy.js';
import { pluginHostHeaders } from './host-headers.js';
import { createLarkReadRouter, type ReadServer } from './read-router.js';
import {
  createCliRelayRouter, LARK_READ_RELAY_ROUTE, parseRelayRequest, readRelayBody, serveRelayedRead, type ClientRequest,
} from './relay.js';
import { logger } from '../../../utils/logger.js';
import type { LarkExchangeV1 } from '../events/contract.js';
import {
  appendLarkExchange, createExchangeRecorder, defaultDataDir, drainLarkExchangeSpool, exchangeObserved,
  exchangeObservers, forwardLarkExchange,
} from '../events/lark-exchange.js';
import { HOST_EVENT_ROUTE, ownedEventJournal, ownsEventJournal } from '../events/publisher.js';
import { getBot } from '../../../bot-registry.js';
import { readPluginCardActionToken } from '../card-actions/auth.js';
import { appendLarkCallLedger, chatOfMessageDirect, readFeishuDirect } from './direct-read.js';
import { resolveSessionContext } from '../../session-marker.js';
import { constantTimeEqual, handlePluginLarkRead, PLUGIN_LARK_READ_PREFIX, writeHostApiResult, type HostApiDeps } from './host-api.js';

export type IpcRoute = (
  method: string, path: string,
  handler: (req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => Promise<void> | void,
) => void;

const toV1 = ({ appId: _appId, ...exchange }: LarkExchange): LarkExchangeV1 => exchange;

function appendOwned(appId: string, exchange: LarkExchangeV1): void {
  const lost = appendLarkExchange(ownedEventJournal(appId), appId, exchangeObservers(appId), exchange);
  if (lost) logger.warn(`[plugin-events] app=${appId} coverage_gap reason=retention total=${lost}`);
}

const drained = new Set<string>();
/**
 * Append exchanges CLI processes spooled while this daemon was unreachable.
 * Runs once per bot, before the first exchange this daemon appends and before
 * it routes a read.
 */
export function drainSpooledExchanges(appId: string): void {
  if (drained.has(appId) || !ownsEventJournal(appId)) return;
  drained.add(appId);
  try {
    const count = drainLarkExchangeSpool(defaultDataDir(), appId, exchange => appendOwned(appId, exchange));
    if (count) logger.info(`[plugin-events] app=${appId} appended ${count} spooled exchange(s)`);
  } catch (error) {
    logger.warn(`[plugin-events] app=${appId} coverage_gap reason=exchange_spool_unreadable ${error instanceof Error ? error.name : ''}`);
  }
}

let installedListener = false;
function installExchangeListener(): void {
  if (installedListener) return;
  installedListener = true;
  const record = createExchangeRecorder({
    owns: ownsEventJournal,
    appendLocally: (appId, exchange) => { drainSpooledExchanges(appId); appendOwned(appId, exchange); },
    forward: (appId, exchange) => forwardLarkExchange(appId, exchange, HOST_EVENT_ROUTE),
    dataDir: defaultDataDir,
  });
  onLarkExchange(exchange => record(exchange.appId, toV1(exchange)), exchangeObserved);
}

/** The chat of a message: the journal's location index first, then Feishu. */
async function chatOfMessage(appId: string, messageId: string): Promise<string | undefined> {
  try {
    const known = ownsEventJournal(appId) ? ownedEventJournal(appId).locate('', messageId)?.chatId : undefined;
    if (known) return known;
  } catch { /* ask Feishu */ }
  return chatOfMessageDirect(appId, messageId);
}

/** Plugins of this bot that may serve its reads: they declare `larkReads`
 * and hold `lark.read.serve` somewhere. Nothing is read from disk for a bot
 * without such a grant. */
export function readServers(appId: string): ReadServer[] {
  let bot;
  try { bot = getBot(appId)?.config; } catch { return []; }
  const grants = bot?.pluginGrants;
  if (!bot || !grants || !Object.values(grants).some(grant => grant.some(rule => rule.capabilities.includes('lark.read.serve')))) return [];
  const global = readGlobalConfig();
  const registry = readPluginRegistryReadOnly();
  const observers = resolveEventObservers(bot, global, registry);
  return resolveEffectivePluginIds(bot, global).flatMap(pluginId => {
    const grant = grants[pluginId];
    const reads = registry.plugins[pluginId]?.contributions?.larkReads;
    if (!grant || !reads || !grant.some(rule => rule.capabilities.includes('lark.read.serve'))) return [];
    const receivesGaps = observers.find(observer => observer.pluginId === pluginId)?.types.has(HOST_GAP_EVENT) === true;
    return [{ pluginId, basePath: reads.basePath, routes: reads.routes, grant, receivesGaps }];
  });
}

const reserveMs = () => pluginEventPolicy().readDirectReserveMs;

let daemonRouter: ReturnType<typeof createLarkReadRouter> | undefined;
function readRouter() {
  return daemonRouter ??= createLarkReadRouter({
    servers: readServers,
    service: pluginId => {
      const state = readPluginServiceState(pluginId);
      if (state?.pluginId !== pluginId || state.status !== 'online' || typeof state.port !== 'number') return;
      try { return { port: state.port, token: readPluginCardActionToken(pluginId) }; } catch { return; }
    },
    locateChat: (appId, messageId) => {
      try { return ownsEventJournal(appId) ? ownedEventJournal(appId).locate('', messageId)?.chatId : undefined; }
      catch { return undefined; }
    },
    readDirect: request => readFeishuDirect(request, { stream: false, waiting: true }),
    hostHeaders: pluginHostHeaders,
    reserveMs,
    beforeRoute: drainSpooledExchanges,
    fetch: (url, init) => loopbackFetch(url, init),
    report: (appId, line) => logger.warn(`[plugin-lark-reads] app=${appId} ${line}`),
  });
}

/** A read another plugin made with no-cache went to Feishu: tell the read server. */
async function reportLive(request: LarkGet, response: LarkResponse): Promise<void> {
  const messageId = /^\/open-apis\/im\/v1\/messages\/(om_[^/]+)$/.exec(request.path)?.[1];
  await emitLarkExchange({
    appId: request.appId, exchangeId: randomUUID(), at: Date.now(), method: 'GET', path: request.path,
    query: request.query, status: response.status, response: response.body, operation: 'read', direct: 'live',
    ...(messageId ? { messageId } : {}),
  });
}

export function hostApiDeps(): HostApiDeps {
  return {
    servingPlugin: request => readRouter().serverFor(request)?.pluginId,
    route: request => readRouter().serve(request, { totalMs: 15_000 }),
    reportLive,
    servesApp: appId => ownsEventJournal(appId),
    grant: (appId, pluginId) => {
      try { return getBot(appId)?.config.pluginGrants?.[pluginId]; } catch { return undefined; }
    },
    tokenMatches: (pluginId, token) => {
      try { return constantTimeEqual(readPluginCardActionToken(pluginId), token); } catch { return false; }
    },
    readDirect: (request, options) => readFeishuDirect(request, options),
    chatOfMessage,
    ledger: (appId, line) => appendLarkCallLedger(defaultDataDir(), appId, line),
  };
}

/** Daemon: record exchanges in the journal this daemon owns; let plugins read
 * Feishu through it. */
export function installPluginLarkReads(options: { ipcRoute: IpcRoute }): void {
  installExchangeListener();
  setLarkReadRouter(readRouter());
  const deps = hostApiDeps();
  options.ipcRoute('GET', `${PLUGIN_LARK_READ_PREFIX}/open-apis/.+`, async (req, res) => {
    writeHostApiResult(res, await handlePluginLarkRead(req, deps));
  });
  // CLI reads; the server-wide trusted-host check already ran.
  options.ipcRoute('POST', LARK_READ_RELAY_ROUTE, async (req, res) => {
    let relay;
    try { relay = parseRelayRequest(await readRelayBody(req)); } catch { relay = undefined; }
    if (!relay || !ownsEventJournal(relay.appId)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_relay_read' }));
      return;
    }
    const client = getBotClient(relay.appId) as unknown as { request: ClientRequest };
    await serveRelayedRead(relay, config => client.request(config), res);
  });
}

function turnMessage(): string | undefined {
  try {
    const sessionId = process.env.BOTMUX_SESSION_ID;
    const turnId = resolveSessionContext(defaultDataDir(), sessionId)?.turnId;
    return turnId?.startsWith('om_') ? turnId : undefined;
  } catch {
    return undefined;
  }
}

let installedRelay = false;
/** CLI: hand exchanges to the daemon (or the spool) before the caller goes on,
 * and read through the daemon when the bot has a read server. */
export function installCliLarkRelay(): void {
  installExchangeListener();
  if (installedRelay) return;
  installedRelay = true;
  setLarkReadRouter(createCliRelayRouter({
    mayServe: appId => {
      try {
        return Object.values(getBot(appId)?.config.pluginGrants ?? {})
          .some(grant => grant.some(rule => rule.capabilities.includes('lark.read.serve')));
      } catch { return false; }
    },
    post: (appId, path, body, signal) => {
      const daemon = findOnlineDaemon(appId);
      if (!daemon) return undefined;
      return fetchDaemonIpc(daemon.ipcPort, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal });
    },
    turnMessage,
    consumer: () => `cli:${/^[a-z0-9_-]{1,32}$/.test(process.argv[2] ?? '') ? process.argv[2] : 'read'}`,
    reserveMs,
  }));
}
