import type { PluginEventSubscription } from '../types.js';

export const EVENT_ENDPOINT = '/botmux/events/v1';
export const PROPOSAL_ENDPOINT = '/botmux/event-proposals/v1';
export const CARD_EVENT = 'card.action.trigger';
export const HOST_TURN_EVENTS = {
  admitted: 'host.turn.admitted_v1',
  committed: 'host.turn.input_committed_v1',
  terminal: 'host.turn.terminal_v1',
} as const;
export const HOST_DELIVERY_EVENT = 'host.delivery.confirmed_v1';
export const WEBHOOK_EVENT = 'webhook.ingress.received_v1';
const HOST_EVENTS = new Set<string>([...Object.values(HOST_TURN_EVENTS), HOST_DELIVERY_EVENT]);

export function eventSourceForType(type: string): PluginEventSubscription['source'] | undefined {
  if (HOST_EVENTS.has(type)) return 'host';
  if (type === WEBHOOK_EVENT) return 'webhook';
  if (!type.startsWith('host.') && !type.startsWith('webhook.')) return 'feishu';
}

export function isEventType(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && eventSourceForType(value) !== undefined
    && (value === CARD_EVENT || /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+_v[1-9][0-9]*$/.test(value));
}

export function readEventSubscriptions(raw: unknown): PluginEventSubscription[] | undefined {
  if (raw === undefined) return;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 16) throw new Error('invalid_plugin_events');
  const seen = new Set<string>();
  return raw.map(value => {
    if (!value || !['observe', 'propose'].includes(value.mode) || value.endpoint !== EVENT_ENDPOINT
      || !Array.isArray(value.types) || value.types.length < 1 || value.types.length > 64) {
      throw new Error('invalid_plugin_event_subscription');
    }
    const types: string[] = [];
    for (const type of value.types) {
      if (!isEventType(type) || eventSourceForType(type) !== value.source || seen.has(type)) {
        throw new Error('invalid_or_duplicate_plugin_event_type');
      }
      seen.add(type);
      types.push(type);
    }
    return { source: value.source, mode: value.mode, endpoint: EVENT_ENDPOINT, types };
  });
}

export type EventScope =
  | { kind: 'chat'; id: string; threadId?: string }
  | { kind: 'document' | 'meeting'; id: string }
  | { kind: 'unresolved' };

export interface EventV1 {
  schemaVersion: 1;
  id: string;
  source: (
    | { kind: 'feishu'; appId: string; botOpenId?: string }
    | { kind: 'host'; appId: string }
    | { kind: 'webhook'; appId: string; connectorId: string }
  ) & { tenantKey?: string };
  scope: EventScope;
  kind: string;
  providerType: string;
  occurredAt?: number;
  receivedAt: number;
  partition: string;
  seq: number;
  provenance: 'live' | 'recovered' | 'polled';
  actor?: { kind: 'app' | 'user' | 'unknown'; openId?: string; userId?: string; unionId?: string; appId?: string };
  subject?: { kind: string; id: string };
  correlation?: { sessionId?: string; turnId?: string; dispatchAttempt?: number; sourceMessageId?: string; proposalId?: string };
  data: unknown;
  raw?: unknown;
  nativeDisposition?: 'claimed' | 'eligible' | 'prohibited';
  nativeRevision?: number;
  /** Journal metadata stripped before delivery. */
  proposalRecipients?: string[];
}

/** Display projection of a Feishu message. Provider body and timestamps
 * remain separate from rendered text and its matching attachment references. */
export type FeishuMessagePresentationV1 =
  | { kind: 'runtime' }
  | {
    kind: 'content';
    text: string;
    rawText?: string;
    mentions?: Array<{ key: string; name: string; openId?: string; appId?: string; userId?: string; unionId?: string }>;
    resources?: Array<{ type: string; key: string; name?: string }>;
    cardProjected?: boolean;
  };
