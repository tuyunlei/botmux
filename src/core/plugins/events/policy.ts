import { readGlobalConfig } from '../../../global-config.js';

/**
 * Operator policy for plugin event delivery and proposals (`config.json` →
 * `pluginEvents`). None of these has an external source, so each is
 * configurable; the defaults and their reasons:
 *
 * - `proposalTtlMs` (30 min): how long after an event a plugin's proposal for
 *   it is still executed. Long enough for a plugin service restart plus a slow
 *   judgement; short enough that a start never answers a conversation that
 *   has long moved on.
 * - `maxAttempts` (5) and `retryBaseMs` (1 s, doubling): how often an event a
 *   running service rejects is retried before it is quarantined (1+2+4+8 s,
 *   about 15 s). A service that is down pauses its lane instead and does not
 *   use attempts; what remains is usually deterministic, so a short series
 *   separates a crash-and-restart blip from a poison event.
 */
export interface PluginEventPolicy { proposalTtlMs: number; maxAttempts: number; retryBaseMs: number; readDirectReserveMs: number }

/**
 * - `readDirectReserveMs` (5 s): of a host read's deadline, the time kept back
 *   for one direct Feishu read when the plugin that serves reads is down,
 *   slow, or answers badly. Feishu reads take well under a second; 5 s covers
 *   a slow one. The plugin gets the rest.
 */
export const DEFAULT_PLUGIN_EVENT_POLICY: PluginEventPolicy = {
  proposalTtlMs: 30 * 60_000, maxAttempts: 5, retryBaseMs: 1000, readDirectReserveMs: 5000,
};

export function pluginEventPolicy(): PluginEventPolicy {
  try {
    return { ...DEFAULT_PLUGIN_EVENT_POLICY, ...readGlobalConfig().pluginEvents };
  } catch {
    return DEFAULT_PLUGIN_EVENT_POLICY;
  }
}

export const proposalTtl = (): number => pluginEventPolicy().proposalTtlMs;

/**
 * How many lanes of one plugin may have a delivery in flight at once. Each
 * delivery is one request of up to 10 s, and plugin services are often
 * single-threaded (an `http.server` without threads), so more concurrent
 * requests would only queue in the service's socket. 8 is the number the
 * one-second sweep used to share across all plugins; it is now per plugin, so
 * a slow plugin only slows itself.
 */
export const MAX_LANES_IN_FLIGHT = 8;
