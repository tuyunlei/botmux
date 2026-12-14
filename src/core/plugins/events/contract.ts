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
/** Events of a lane this plugin will never receive (retention or quarantine),
 * delivered in their place in the lane. See `DeliveryGapV1`. */
export const HOST_GAP_EVENT = 'host.delivery.gap_v1';
/** One request/response pair between the host and Feishu, in the chat's
 * Feishu lane. See `LarkExchangeV1`. */
export const HOST_EXCHANGE_EVENT = 'host.lark.exchange_v1';
export const WEBHOOK_EVENT = 'webhook.ingress.received_v1';
const HOST_EVENTS = new Set<string>([
  ...Object.values(HOST_TURN_EVENTS), HOST_DELIVERY_EVENT, HOST_GAP_EVENT, HOST_EXCHANGE_EVENT,
]);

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
  correlation?: { sessionId?: string; turnId?: string; dispatchAttempt?: number; sourceMessageId?: string; proposalId?: string; originTurnId?: string; originDispatchAttempt?: number };
  /** The host chooses the receiving session from the reacted message's location.
   * Older hosts omit this field and route to the correlated sender instead. */
  reactionTargetMode?: 'location';
  /** Whether the host permits a start on the reacted message. Also sent on removal
   * so consumers can match it to the same reaction batch. Older hosts omit it. */
  reactionStartEligible?: boolean;
  data: unknown;
  raw?: unknown;
  /** Routing summary of `native`. For observed app messages, `eligible`
   * means the host declined and the plugin may judge the message. The
   * `native.delegable` flag describes start permission. */
  nativeDisposition?: 'claimed' | 'eligible' | 'prohibited';
  nativeRevision?: number;
  /** What the host's own message handling did with this message. Present for
   * proposal recipients and for turn routers observing other apps' messages. */
  native?: NativeOutcomeV1;
  /** Verifiable addressing facts of a message event, computed by the host. */
  addressing?: MessageAddressingV1;
  /** Journal metadata stripped before delivery. */
  proposalRecipients?: string[];
  /** Main-line reaction consumers waiting for authoritative wake location. */
  reactionRefreshRecipients?: string[];
}

/**
 * Why the host did not take a message itself. Facts, not judgements: a plugin
 * decides what a declined message means; the host only says what happened.
 * Reasons marked `true` can be delegable. Whether a message is delegable to a
 * given plugin depends on its grant: by default only `not_addressed` from a
 * person allowed to talk; see `delegableFor` in proposals.ts.
 */
export const NATIVE_DECLINE_REASONS = {
  /** Nobody addressed this bot and no mention policy took the message. */
  not_addressed: true,
  /** It @-mentions someone else (not this bot); native handling yields. */
  mentions_other: true,
  /** The sender may not talk to this bot; native handling ignores un-@ messages from them. */
  sender_not_allowed: true,
  /** The sender is blocked by the operator. */
  sender_blocked: false,
  /** This bot's own message. */
  self: false,
  /** A slash or control command. */
  command: false,
  /** The body holds an unresolved mention placeholder that may address this bot. */
  mention_placeholder: false,
  /** The bot's own identity is unknown, so mentions cannot be checked. */
  bot_identity_unknown: false,
  /** An @ of this bot from a sender without permission: the host asked the owner instead. */
  grant_requested: false,
  /** Another handler owns it (imported topic, substitute mode, bot hall). */
  yielded: false,
  /** A direct message the host ignored. */
  p2p: false,
  /** The host restarted while deciding. */
  host_restart: false,
  /** An edit of a message whose receive this host never decided. */
  edit_without_receive: false,
  /** Handed to the host's own handling, which had not claimed it when the decision settled. */
  dispatched: false,
  /** No recorded reason. */
  unclassified: false,
} as const;
export type NativeDeclineReason = keyof typeof NATIVE_DECLINE_REASONS;
export const isDelegableReason = (reason: string | undefined): boolean =>
  !!reason && (NATIVE_DECLINE_REASONS as Record<string, boolean>)[reason] === true;

export interface NativeOutcomeV1 {
  disposition: 'claimed' | 'declined';
  reason?: NativeDeclineReason;
  /** This plugin may propose to start a turn for it, given its grant. */
  delegable: boolean;
  /** The sender's talk permission when the host decided. */
  talk?: 'allowed' | 'denied' | 'blocked';
  revision: number;
}

export interface MessageAddressingV1 {
  mentionsBot: boolean;
  mentionsAll: boolean;
  /** Mentioned members other than this bot and @all. */
  mentioned: Array<{ kind: 'user' | 'app' | 'unknown'; openId?: string; appId?: string; name?: string }>;
  repliesTo?: {
    messageId: string;
    author: 'bot' | 'other' | 'unknown';
    /** The replied-to message was sent by a turn a plugin proposal started. */
    pluginTurn?: boolean;
  };
}

/**
 * `data` of a `host.delivery.gap_v1` event. The plugin will never receive the
 * lane's events from `fromSeq` to `toSeq` that were addressed to it: retention
 * removed them before they were acknowledged, or the plugin's service kept
 * rejecting one until it was quarantined. The gap takes the place of the last
 * of them in the lane, so it arrives after every earlier event of the lane and
 * before every later one. A plugin that keeps a projection marks that stretch
 * as unknown. The envelope's `seq` is `toSeq` and its `partition` is the lane.
 */
export interface DeliveryGapV1 {
  reason: 'retention' | 'quarantine';
  /** How many of this plugin's events in the lane are lost. */
  lost: number;
  fromSeq: number;
  toSeq: number;
  firstReceivedAt: number;
  lastReceivedAt: number;
  /** Quarantine only: the event the service rejected and the last error. */
  eventId?: string;
  error?: string;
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

/**
 * `data` of a `host.lark.exchange_v1` event: one request and Feishu's answer,
 * written to the journal before the caller got the result. Successful IM
 * writes, and reads a read server would have answered that went to Feishu
 * directly (`direct`). Never auth endpoints, upload bytes or request headers.
 * The event's `partition` is the chat's Feishu lane, so a plugin receives it
 * in order with that chat's Feishu events.
 */
export interface LarkExchangeV1 {
  /** Stable per exchange; the event ID is derived from it. */
  exchangeId: string;
  /** ms, when the response arrived. */
  at: number;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** `/open-apis/…`, path parameters interpolated. */
  path: string;
  /** Repeated keys joined with `,`. */
  query: Record<string, string>;
  /** Writes only. `{omitted: true, bytes}` when over the size bound. */
  requestBody?: unknown;
  status: number;
  /** Feishu's JSON body; `{omitted: true, bytes}` when over the size bound or a file. */
  response: unknown;
  operation?: 'send' | 'reply' | 'edit' | 'update_card' | 'recall' | 'forward' | 'merge_forward'
    | 'reaction_add' | 'reaction_remove' | 'pin' | 'unpin' | 'cardkit_update' | 'read';
  messageId?: string;
  chatId?: string;
  /** CardKit updates: the card. */
  cardId?: string;
  /** CardKit streaming updates are coalesced: the first at once, then at most
   * one per card per 2 s, and always the final one. */
  streaming?: { final: boolean };
  /** Why a read that a read server would answer went to Feishu directly. */
  direct?: 'live' | 'fallback' | 'unrouted';
}
