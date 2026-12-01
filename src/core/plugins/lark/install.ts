/**
 * Assembly of the plugin Feishu hooks: which process registers what on the
 * transport (`src/im/lark/transport/hooks.ts`). The daemon calls
 * `installPluginLarkReads` once at startup; the CLI calls
 * `installCliLarkRelay` before it reads or writes Feishu.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { onLarkExchange, type LarkExchange } from '../../../im/lark/transport/hooks.js';
import { logger } from '../../../utils/logger.js';
import type { LarkExchangeV1 } from '../events/contract.js';
import {
  appendLarkExchange, createExchangeRecorder, defaultDataDir, drainLarkExchangeSpool, exchangeObserved,
  exchangeObservers, forwardLarkExchange,
} from '../events/lark-exchange.js';
import { HOST_EVENT_ROUTE, ownedEventJournal, ownsEventJournal } from '../events/publisher.js';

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

/** Daemon: record exchanges in the journal this daemon owns. */
export function installPluginLarkReads(_options: { ipcRoute: IpcRoute }): void {
  installExchangeListener();
}

/** CLI: hand exchanges to the daemon (or the spool) before the caller goes on. */
export function installCliLarkRelay(): void {
  installExchangeListener();
}
