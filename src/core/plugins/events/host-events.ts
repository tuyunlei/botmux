import { createHash } from 'node:crypto';
import { HOST_DELIVERY_EVENT, HOST_TURN_EVENTS, WEBHOOK_EVENT, type EventScope, type EventV1, type LarkExchangeV1 } from './contract.js';
import type { TurnSendKind } from '../../../services/turn-send-ledger.js';
import type { FeishuMessageLocation } from './feishu.js';
import { proposalIdFromTurnId } from './proposal-contract.js';

type Correlation = NonNullable<EventV1['correlation']>;
type Draft = Omit<EventV1, 'seq'>;
export type TurnStage = keyof typeof HOST_TURN_EVENTS;
/** Origin for observing an explicit topic send. This is never a routing correlation. */
export type PublicationOrigin = {
  chatId: string; sessionId: string; turnId: string; dispatchAttempt?: number; sourceMessageId?: string;
};

// Leave room for the event envelope in the 128 KiB journal record.
export const MAX_DELIVERY_CONTENT_BYTES = 96 * 1024;

/**
 * A host event as plain data, so a process that does not own the journal can
 * hand it to the daemon that does. The daemon builds the stored event from it.
 * A delivery acknowledgment may carry rendered text from a confirmed write.
 * It must never carry transport headers, callback values, or credentials.
 */
export type HostEventRequest =
  | {
    op: 'turn'; appId: string; stage: TurnStage; sessionId: string; scope: EventScope;
    turnId: string; dispatchAttempt?: number; status?: string; completedAtMs?: number; sourceMessageId?: string;
  }
  | {
    op: 'delivery'; appId: string; operation: 'send' | 'update' | 'recall'; messageId: string;
    chatId?: string; threadId?: string; parentId?: string; operationId?: string;
    revision?: string | number; messageType?: string; content?: string;
    needsAttentionFrom?: string; responseKind?: TurnSendKind; correlation?: Correlation;
    publicationOrigin?: PublicationOrigin;
  }
  | { op: 'webhook'; appId: string; event: Draft; fingerprint: string }
  | { op: 'exchange'; appId: string; exchange: LarkExchangeV1 };
/** Turn and delivery acknowledgements, built by the daemon from the request. */
export type HostReceipt = Exclude<HostEventRequest, { op: 'webhook' } | { op: 'exchange' }>;

export function isDeliveryResponseKind(value: unknown): value is TurnSendKind {
  return value === 'progress' || value === 'auxiliary' || value === 'final';
}

export function isAttentionRecipient(value: unknown): value is string {
  return typeof value === 'string' && /^ou_[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function eventId(...parts: (string | number | undefined)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function chatScope(chatId?: string, threadId?: string): EventScope {
  return chatId?.startsWith('oc_')
    ? { kind: 'chat', id: chatId, ...(threadId && /^(?:om|omt)_/.test(threadId) ? { threadId } : {}) }
    : { kind: 'unresolved' };
}

function partition(appId: string, scope: EventScope, sessionId?: string): string {
  return JSON.stringify([appId, 'host', scope.kind, 'id' in scope ? scope.id : sessionId]);
}

export function hostEventType(request: HostReceipt): string {
  return request.op === 'turn' ? HOST_TURN_EVENTS[request.stage] : HOST_DELIVERY_EVENT;
}

export function buildHostEvent(
  request: HostReceipt,
  locate: (tenant: string, message: string) => FeishuMessageLocation | undefined,
): Draft {
  const { appId } = request;
  if (request.op === 'turn') {
    const { stage, sessionId, scope, turnId, dispatchAttempt, status, completedAtMs, sourceMessageId } = request;
    const providerType = HOST_TURN_EVENTS[stage];
    return {
      id: eventId(appId, providerType, sessionId, turnId, dispatchAttempt),
      schemaVersion: 1, source: { kind: 'host', appId }, scope, providerType,
      kind: { admitted: 'turn.admitted', committed: 'turn.input_committed', terminal: 'turn.terminal' }[stage],
      partition: partition(appId, scope, sessionId), receivedAt: Date.now(), provenance: 'live',
      ...(stage === 'terminal' && completedAtMs ? { occurredAt: completedAtMs } : {}),
      subject: { kind: 'turn', id: turnId },
      correlation: { sessionId, turnId, dispatchAttempt,
        ...(sourceMessageId ? { sourceMessageId } : {}),
        ...(proposalIdFromTurnId(turnId) ? { proposalId: proposalIdFromTurnId(turnId) } : {}),
      },
      data: stage === 'terminal' ? { status } : stage === 'committed' ? { evidence: 'worker_queue_commit' } : {},
    };
  }
  const { operation, messageId, parentId, correlation, revision, content, publicationOrigin } = request;
  const location = request.chatId && request.threadId ? undefined
    : locate('', messageId) ?? (parentId ? locate('', parentId) : undefined);
  const chatId = request.chatId ?? location?.chatId;
  const threadId = request.threadId ?? (location?.chatId === chatId ? location?.threadId : undefined);
  const scope = chatScope(chatId, threadId);
  return {
    id: eventId(appId, HOST_DELIVERY_EVENT, operation, messageId,
      operation === 'update' ? request.operationId : undefined),
    schemaVersion: 1, source: { kind: 'host', appId }, scope, kind: 'delivery.confirmed',
    providerType: HOST_DELIVERY_EVENT, partition: partition(appId, scope, correlation?.sessionId),
    receivedAt: Date.now(), provenance: 'live', subject: { kind: 'message', id: messageId }, correlation,
    data: { operation, messageType: request.messageType, parentId, revision,
      ...(content === undefined ? {} : { content }),
      ...(request.responseKind === undefined ? {} : { responseKind: request.responseKind }),
      ...(operation === 'send' && scope.kind === 'chat' && publicationOrigin?.chatId === scope.id
        ? { publicationOrigin } : {}),
      ...(operation === 'send' && request.needsAttentionFrom ? { needsAttentionFrom: request.needsAttentionFrom } : {}) },
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

function parseScope(value: unknown): EventScope | undefined {
  if (!record(value)) return;
  if (value.kind === 'unresolved') return { kind: 'unresolved' };
  if (value.kind === 'chat' && text(value.id) && optional(value.threadId, text)) return value as EventScope;
}

function parseCorrelation(value: unknown): boolean {
  return record(value) && optional(value.sessionId, text) && optional(value.turnId, text)
    && optional(value.dispatchAttempt, count) && optional(value.sourceMessageId, text)
    && optional(value.proposalId, text)
    && optional(value.originTurnId, text) && optional(value.originDispatchAttempt, count);
}

function parsePublicationOrigin(value: unknown): boolean {
  return record(value) && typeof value.chatId === 'string' && value.chatId.startsWith('oc_') && text(value.chatId)
    && text(value.sessionId) && text(value.turnId)
    && Object.keys(value).every(key => ['chatId', 'sessionId', 'turnId', 'dispatchAttempt', 'sourceMessageId'].includes(key))
    && optional(value.dispatchAttempt, count) && optional(value.sourceMessageId, text);
}

/** Validate a request received over IPC. Returns undefined for any other shape. */
export function parseHostEventRequest(raw: unknown): HostEventRequest | undefined {
  if (!record(raw) || !text(raw.appId)) return;
  if (raw.op === 'turn') {
    if (typeof raw.stage !== 'string' || !Object.hasOwn(HOST_TURN_EVENTS, raw.stage) || !text(raw.sessionId) || !text(raw.turnId)
      || !parseScope(raw.scope) || !optional(raw.dispatchAttempt, count) || !optional(raw.status, text)
      || !optional(raw.completedAtMs, count) || !optional(raw.sourceMessageId, text)) return;
    return raw as HostEventRequest;
  }
  if (raw.op === 'delivery') {
    if (!['send', 'update', 'recall'].includes(raw.operation as string) || !text(raw.messageId)
      || !optional(raw.chatId, text) || !optional(raw.threadId, text) || !optional(raw.parentId, text)
      || !optional(raw.operationId, text) || !optional(raw.messageType, text)
      || !optional(raw.revision, value => text(value) || count(value))
      || !optional(raw.content, value => raw.revision !== undefined && text(value, MAX_DELIVERY_CONTENT_BYTES)
        && Buffer.byteLength(JSON.stringify(value)) <= MAX_DELIVERY_CONTENT_BYTES)
      || !optional(raw.responseKind, isDeliveryResponseKind)
      || !optional(raw.needsAttentionFrom, value => raw.operation === 'send' && isAttentionRecipient(value))
      || !optional(raw.publicationOrigin, value => raw.operation === 'send'
        && raw.correlation === undefined && parsePublicationOrigin(value))
      || !optional(raw.correlation, parseCorrelation)) return;
    return raw as HostEventRequest;
  }
  if (raw.op === 'exchange') {
    return parseLarkExchange(raw.exchange) ? raw as HostEventRequest : undefined;
  }
  if (raw.op === 'webhook') {
    const event = raw.event;
    if (!text(raw.fingerprint, 128) || !record(event) || !record(event.source) || event.source.kind !== 'webhook'
      || event.source.appId !== raw.appId || event.providerType !== WEBHOOK_EVENT || !text(event.id)
      || !text(event.partition, 4096) || !parseScope(event.scope) || !count(event.receivedAt)) return;
    return raw as HostEventRequest;
  }
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const OPERATIONS = new Set(['send', 'reply', 'edit', 'update_card', 'recall', 'forward', 'merge_forward',
  'reaction_add', 'reaction_remove', 'pin', 'unpin', 'cardkit_update', 'read']);

/** Validate an exchange record received over IPC or read from a spool file. */
export function parseLarkExchange(value: unknown): value is LarkExchangeV1 {
  if (!record(value) || !text(value.exchangeId, 128) || !count(value.at) || !METHODS.has(value.method as string)
    || !text(value.path, 2048) || !(value.path as string).startsWith('/open-apis/') || !record(value.query)
    || !Object.values(value.query).every(item => typeof item === 'string')
    || !Number.isSafeInteger(value.status) || !('response' in value)
    || !optional(value.operation, item => OPERATIONS.has(item as string))
    || !optional(value.messageId, text) || !optional(value.chatId, text) || !optional(value.cardId, text)
    || !optional(value.streaming, item => record(item) && typeof item.final === 'boolean')
    || !optional(value.direct, item => ['live', 'fallback', 'unrouted'].includes(item as string))) return false;
  return true;
}
