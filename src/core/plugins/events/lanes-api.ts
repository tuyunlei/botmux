/**
 * A plugin asks which of its event lanes the host still owes it something on.
 *
 *   GET /api/plugins/events/v1/lanes
 *   Authorization: Bearer <the plugin's service token>, X-Botmux-Plugin, X-Lark-App-Id
 *
 * The response includes the same app’s X-Botmux-Ingress connection stamp.
 * → 200 `{ at, throughSeq, pending: [{ partition, events, gaps, headSeq, oldestReceivedAt }] }`
 *
 * Every event the journal held for the calling plugin at `at` (sequence
 * numbers up to `throughSeq`) on a lane not listed in `pending` has been
 * delivered and acknowledged, or replaced by a gap the plugin acknowledged; a
 * delivery in flight or a gap not yet taken lists its lane. `at` and the list
 * are read in one journal transaction, so an append cannot fall between them.
 * A quiet lane is therefore caught up as soon as it is absent from `pending`:
 * a plugin that keeps a copy of the lanes (feishu-mirror) needs no new event to
 * know that nothing is queued for it. Only the caller's own lanes are shown.
 */
import type { IncomingMessage } from 'node:http';
import { isValidPluginId } from '../ids.js';
import type { HostApiResult } from '../lark/host-api.js';
import type { LaneStatus } from './journal.js';

export const PLUGIN_EVENT_LANES_ROUTE = '/api/plugins/events/v1/lanes';

export function isPluginEventLanesRoute(method: string, pathname: string): boolean {
  return method === 'GET' && pathname === PLUGIN_EVENT_LANES_ROUTE;
}

export interface LanesApiDeps {
  /** This daemon owns the bot's event journal. */
  servesApp(appId: string): boolean;
  /** Constant-time check of the plugin's service token. */
  tokenMatches(pluginId: string, token: string): boolean;
  /** The plugin's lane status from the bot's journal (`EventJournal.laneStatus`). */
  laneStatus(appId: string, pluginId: string): LaneStatus;
  ingress(appId: string): string;
}

function header(req: Pick<IncomingMessage, 'headers'>, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function denied(reason: string): HostApiResult {
  return {
    status: 403, headers: { 'content-type': 'application/json', 'x-botmux-denied': reason },
    body: { code: -1, msg: `lanes_denied:${reason}` },
  };
}

export function handlePluginEventLanes(req: Pick<IncomingMessage, 'headers' | 'method'>, deps: LanesApiDeps): HostApiResult {
  const pluginId = header(req, 'x-botmux-plugin');
  const token = /^Bearer\s+(\S+)$/i.exec(header(req, 'authorization') ?? '')?.[1];
  if (!pluginId || !isValidPluginId(pluginId) || !token || !deps.tokenMatches(pluginId, token)) return denied('unauthenticated');
  if (header(req, 'origin') !== undefined) return denied('origin');
  if ((req.method ?? 'GET') !== 'GET') return denied('method');
  const appId = header(req, 'x-lark-app-id');
  if (!appId || !deps.servesApp(appId)) return denied('app');
  try {
    const body = deps.laneStatus(appId, pluginId);
    return { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store',
      'x-botmux-ingress': deps.ingress(appId) }, body };
  } catch {
    // The journal could not be read: the caller must keep treating its lanes as unknown.
    return { status: 503, headers: { 'content-type': 'application/json' }, body: { code: -1, msg: 'journal_unavailable' } };
  }
}
