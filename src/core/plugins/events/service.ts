import { PLUGIN_COMMAND_TIMEOUT_MS } from '../commands/protocol.js';
import { loopbackFetch } from '../../loopback-fetch.js';
import { readPluginCardActionToken } from '../card-actions/auth.js';
import { readPluginServiceState } from '../service-manager.js';
import { EVENT_ENDPOINT, PROPOSAL_ENDPOINT, type EventV1 } from './contract.js';
import type { SubmissionResult } from './proposal-contract.js';
import { pluginHostHeaders } from '../lark/host-headers.js';

/** Statuses that mean "not serving right now", not "this event is bad". */
const UNAVAILABLE_STATUSES = new Set([502, 503, 504]);

/**
 * `event_service_unavailable` means the plugin's service is not there to take
 * the event (stopped, restarting, refusing connections, or answering 502-504).
 * The runtime pauses the lane and retries without counting an attempt. Every
 * other error is about this delivery and counts toward quarantine.
 */
async function postJson(port: number, token: string, endpoint: string, body: unknown, signal: AbortSignal, limit: number,
  extraHeaders: Record<string, string> = {}) {
  let response: Response;
  try {
    response = await loopbackFetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: 'POST',
      // Upstream's bound for a host request a plugin service answers.
      signal: AbortSignal.any([signal, AbortSignal.timeout(PLUGIN_COMMAND_TIMEOUT_MS)]),
      headers: { ...extraHeaders, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (!signal.aborted && (error as { code?: unknown })?.code === 'ECONNREFUSED') {
      throw new Error('event_service_unavailable');
    }
    throw error;
  }
  if (UNAVAILABLE_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error('event_service_unavailable');
  }
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('event_delivery_unconfirmed');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('event_ack_too_large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function postPluginEvent(port: number, token: string, event: EventV1, signal: AbortSignal, propose = false): Promise<unknown[] | void> {
  // The plugin learns where to read Feishu through this host and how the
  // host's long connection is doing (X-Botmux-Host, X-Botmux-Ingress).
  const ack = await postJson(port, token, EVENT_ENDPOINT, event, signal, propose ? 128 * 1024 : 4096,
    event.source?.appId ? pluginHostHeaders(event.source.appId) : {});
  const hasProposals = propose && Array.isArray(ack?.proposals);
  if (ack?.schemaVersion !== 1 || ack.acceptedEventId !== event.id
    || Object.keys(ack).length !== (hasProposals ? 3 : 2)) throw new Error('event_ack_mismatch');
  if (hasProposals) return ack.proposals.map((proposal: unknown) => ({ eventId: event.id, proposal }));
}

function serviceAddress(pluginId: string) {
  const service = readPluginServiceState(pluginId);
  const port = service?.port;
  if (service?.pluginId !== pluginId || service.status !== 'online'
    || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('event_service_unavailable');
  }
  return { port, token: readPluginCardActionToken(pluginId) };
}

export async function deliverPluginEvent(pluginId: string, event: EventV1, signal: AbortSignal, propose?: boolean) {
  const { port, token } = serviceAddress(pluginId);
  return postPluginEvent(port, token, event, signal, propose);
}

export async function postPluginProposalExchange(
  port: number, token: string, appId: string, signal: AbortSignal, results?: SubmissionResult[], supportsSourceAppend = false, supportsReactionAppend = false,
): Promise<unknown[]> {
  const body = { schemaVersion: 1, appId,
    ...(results ? { results } : {
      ...(supportsSourceAppend ? { supportsSourceAppend: true } : {}),
      ...(supportsReactionAppend ? { supportsReactionAppend: true } : {}),
    }) };
  const ack = await postJson(port, token, PROPOSAL_ENDPOINT, body, signal, 128 * 1024);
  if (ack?.schemaVersion !== 1 || !Array.isArray(ack.proposals)) throw new Error('event_proposal_ack_mismatch');
  return ack.proposals;
}

export function exchangePluginProposals(pluginId: string, appId: string, signal: AbortSignal, results?: SubmissionResult[], supportsSourceAppend = false, supportsReactionAppend = false) {
  const { port, token } = serviceAddress(pluginId);
  return postPluginProposalExchange(port, token, appId, signal, results, supportsSourceAppend, supportsReactionAppend);
}
