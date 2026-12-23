/**
 * Assembly of the plugin Feishu hooks: which process registers what on the
 * transport (`src/im/lark/transport/hooks.ts`). The daemon calls
 * `installPluginLarkReads` once at startup; the CLI calls
 * `installCliLarkRelay` before it reads or writes Feishu.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  emitLarkExchange, onLarkExchange, readExchange, setLarkCardStore, setLarkReadRouter, type LarkExchange, type LarkGet,
  type LarkReadBudget,
  type LarkResponse,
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
import { larkIngressHeader, pluginHostHeaders } from './host-headers.js';
import { createLarkReadRouter, gapReceiver, type ReadServer, type ReadTarget } from './read-router.js';
import {
  createCliRelayRouter, LARK_READ_RELAY_ROUTE, parseRelayRequest, readRelayBody, serveRelayedRead, type ClientRequest,
} from './relay.js';
import { logger } from '../../../utils/logger.js';
import type { LarkExchangeV1 } from '../events/contract.js';
import {
  appendLarkExchange, createExchangeRecorder, defaultDataDir, exchangeObserved, exchangeSpoolPending, feishuLane,
  exchangeObservers, forwardLarkExchange,
} from '../events/lark-exchange.js';
import { drainOwnedExchangeSpool, HOST_EVENT_ROUTE, lateExchangesThrough, ownedEventJournal, ownsEventJournal } from '../events/publisher.js';
import { getBot } from '../../../bot-registry.js';
import { readPluginCardActionToken } from '../card-actions/auth.js';
import { appendLarkCallLedger, chatOfMessageDirect, readFeishuDirect } from './direct-read.js';
import { resolveSessionContext } from '../../session-marker.js';
import { handlePluginEventLanes, PLUGIN_EVENT_LANES_ROUTE } from '../events/lanes-api.js';
import {
  constantTimeEqual, handlePluginLarkRead, PLUGIN_DOC_TITLES_PREFIX, PLUGIN_LARK_READ_PREFIX, writeHostApiResult,
  type HostApiDeps,
} from './host-api.js';
import { handlePluginDocTitles, type DocTitlesDeps } from './doc-titles.js';
import { executeWithLarkGate } from '../../../im/lark/api-gate.js';
import { normalizeBrand } from '../../../im/lark/lark-hosts.js';
import { LarkTurnRecall } from '../../../services/lark-turn-recall.js';
import { resolveDocumentTitle, type TenantRequest } from '../../../services/message-listener-document-titles.js';

export type IpcRoute = (
  method: string, path: string,
  handler: (req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => Promise<void> | void,
) => void;

const toV1 = ({ appId: _appId, ...exchange }: LarkExchange): LarkExchangeV1 => exchange;

function appendOwned(appId: string, exchange: LarkExchangeV1): void {
  const lost = appendLarkExchange(ownedEventJournal(appId), appId, exchangeObservers(appId), exchange);
  if (lost) logger.warn(`[plugin-events] app=${appId} coverage_gap reason=retention total=${lost}`);
}

/** Append spooled exchanges before this daemon appends or routes anything newer. */
export function drainSpooledExchanges(appId: string): void {
  drainOwnedExchangeSpool(appId);
}

/**
 * Whether the read server's copy of `target` may be incomplete:
 * - spooled exchanges are not in the journal yet (or the spool cannot be
 *   read): every read of the bot, whatever its chat;
 * - late exchanges are in the journal but the plugin has not acknowledged
 *   them all: every read of the bot;
 * - the plugin has a gap of that scope it has not taken (for a read whose
 *   chat is unknown: any gap).
 */
export function isReadSuspended(appId: string, pluginId: string, target: ReadTarget): boolean {
  if (exchangeSpoolPending(defaultDataDir(), appId) !== false) return true;
  if (!ownsEventJournal(appId)) return false;
  try {
    const journal = ownedEventJournal(appId);
    const late = lateExchangesThrough(appId);
    if (late && journal.pendingThrough(pluginId, late)) return true;
    const lanes = target.kind === 'chats' ? target.ids.map(id => feishuLane(appId, id))
      : target.kind === 'unresolved' ? [feishuLane(appId, undefined)] : undefined;
    return journal.gapsPending(pluginId, lanes);
  } catch {
    return true;
  }
}

let installedListener = false;
function installExchangeListener(): void {
  if (installedListener) return;
  installedListener = true;
  const record = createExchangeRecorder({
    owns: ownsEventJournal,
    appendLocally: (appId, exchange) => {
      // Behind an older tail the journal could not take: spool this one too.
      if (!drainOwnedExchangeSpool(appId)) throw new Error('event_spool_tail_pending');
      appendOwned(appId, exchange);
    },
    forward: (appId, exchange) => forwardLarkExchange(appId, exchange, HOST_EVENT_ROUTE),
    dataDir: defaultDataDir,
  });
  onLarkExchange(exchange => record(exchange.appId, toV1(exchange)), exchangeObserved);
}

/** The chat of a message: the journal's location index first, then Feishu. */
async function chatOfMessage(appId: string, messageId: string, budget?: LarkReadBudget): Promise<string | undefined> {
  try {
    const known = ownsEventJournal(appId) ? ownedEventJournal(appId).locate('', messageId)?.chatId : undefined;
    if (known) return known;
  } catch { /* ask Feishu */ }
  return chatOfMessageDirect(appId, messageId, budget);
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
    const declaresGaps = observers.find(observer => observer.pluginId === pluginId)?.types.has(HOST_GAP_EVENT) === true;
    // Gaps must reach the plugin for the same chats it serves.
    const receivesGaps = gapReceiver(grant, declaresGaps, HOST_GAP_EVENT);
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
    suspended: isReadSuspended,
    hostHeaders: pluginHostHeaders,
    reserveMs,
    beforeRoute: drainSpooledExchanges,
    fetch: (url, init) => loopbackFetch(url, init),
    report: (appId, line) => logger.warn(`[plugin-lark-reads] app=${appId} ${line}`),
  });
}

/** A read another plugin made went to Feishu although a read server serves
 * it (no-cache, or the server could not answer): tell the read server. */
async function reportDirect(request: LarkGet, response: LarkResponse, direct: 'live' | 'fallback'): Promise<void> {
  const record = readExchange(request.appId, request, response.status, response.body, direct);
  if (record) await emitLarkExchange(record);
}

export function hostApiDeps(): HostApiDeps {
  return {
    servingPlugin: request => readRouter().serverFor(request)?.pluginId,
    route: (request, budget) => readRouter().serve(request, budget),
    reportDirect,
    servesApp: appId => ownsEventJournal(appId),
    grant: (appId, pluginId) => {
      try { return getBot(appId)?.config.pluginGrants?.[pluginId]; } catch { return undefined; }
    },
    tokenMatches: (pluginId, token) => {
      try { return constantTimeEqual(readPluginCardActionToken(pluginId), token); } catch { return false; }
    },
    readDirect: (request, options) => readFeishuDirect(request, options),
    documentSource: {
      brand: appId => normalizeBrand(getBot(appId).config.brand),
      isRecalled: (appId, chatId, messageId) => new LarkTurnRecall(defaultDataDir(), appId).isRecalled(chatId, messageId),
    },
    chatOfMessage,
    ledger: (appId, line) => appendLarkCallLedger(defaultDataDir(), appId, line),
  };
}

/** Document title lookups for a plugin: the bot's tenant client through the
 * host's rate gate, within the read's deadline, one ledger line per call. */
export function docTitlesDeps(deps: HostApiDeps): DocTitlesDeps {
  return {
    ...deps,
    brand: appId => normalizeBrand(getBot(appId).config.brand),
    documentTitle: (appId, link, { pluginId, reason, budget }) => {
      const request: TenantRequest = async config => {
        const at = Date.now();
        let queueMs = 0;
        let status = 0;
        let code: number | undefined;
        try {
          const left = budget.deadlineAt - Date.now();
          if (left <= 0) throw new Error('lark_read_deadline');
          const signals = [AbortSignal.timeout(left), budget.signal].filter((item): item is AbortSignal => !!item);
          const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
          const answer = await executeWithLarkGate(appId, 'pluginDocTitles', () => {
            queueMs = Date.now() - at;
            return getBotClient(appId).request({ ...config, timeout: Math.max(1, budget.deadlineAt - Date.now()), signal } as any);
          }, { retryMaxAttempts: 0, signal });
          status = 200;
          code = typeof answer?.code === 'number' ? answer.code : undefined;
          return answer;
        } catch (error) {
          const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } })?.response;
          status = typeof response?.status === 'number' ? response.status : 0;
          code = typeof response?.data?.code === 'number' ? response.data.code : undefined;
          throw error;
        } finally {
          deps.ledger(appId, { at, plugin: pluginId, route: `${config.method} ${config.url}`, reason, queueMs,
            durationMs: Date.now() - at, status, ...(code !== undefined ? { code } : {}) });
        }
      };
      return resolveDocumentTitle(appId, link, request);
    },
  };
}

/** Daemon: record exchanges in the journal this daemon owns; let plugins read
 * Feishu through it. */
export function installPluginLarkReads(options: { ipcRoute: IpcRoute }): void {
  installExchangeListener();
  // CardKit cards and their messages, kept in the journal across restarts.
  setLarkCardStore({
    remember: (appId, cardId, messageId) => {
      if (ownsEventJournal(appId)) ownedEventJournal(appId).rememberCard(cardId, messageId, Date.now());
    },
    messageOf: (appId, cardId) => ownsEventJournal(appId) ? ownedEventJournal(appId).cardMessage(cardId) : undefined,
  });
  setLarkReadRouter(readRouter());
  const deps = hostApiDeps();
  options.ipcRoute('GET', `${PLUGIN_LARK_READ_PREFIX}/open-apis/.+`, async (req, res) => {
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(new Error('plugin_reader_gone')); });
    writeHostApiResult(res, await handlePluginLarkRead(req, deps, gone.signal));
  });
  const titles = docTitlesDeps(deps);
  options.ipcRoute('GET', `${PLUGIN_DOC_TITLES_PREFIX}om_[A-Za-z0-9_-]+`, async (req, res) => {
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(new Error('plugin_reader_gone')); });
    writeHostApiResult(res, await handlePluginDocTitles(req, titles, gone.signal));
  });
  // A plugin asks which of its event lanes still owe it something.
  options.ipcRoute('GET', PLUGIN_EVENT_LANES_ROUTE, async (req, res) => {
    writeHostApiResult(res, handlePluginEventLanes(req, {
      servesApp: deps.servesApp, tokenMatches: deps.tokenMatches,
      laneStatus: (appId, pluginId) => ownedEventJournal(appId).laneStatus(pluginId),
      ingress: larkIngressHeader,
    }));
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
