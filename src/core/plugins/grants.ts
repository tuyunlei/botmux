import { isValidPluginId } from './ids.js';

/**
 * Operator grants for plugins, per bot (`bots.json` → `pluginGrants`).
 *
 * A grant is a list of rules. Each rule names event types, a scope and
 * capabilities; a permission holds when one rule covers all three. Rules only
 * add permissions: no capability narrows or widens what another rule allows,
 * and observation is a capability like any other.
 *
 * Turn-input and Feishu-read capabilities are not tied to an event, so a rule
 * that lists only those may omit `events`.
 */
export const EVENT_CAPABILITIES = [
  'observe', 'raw',
  'turn.start', 'turn.start.cross_thread', 'turn.start.quiet', 'turn.start.untrusted', 'turn.start.mentions_other', 'turn.start.trusted',
  'turn.append',
  'message.send', 'message.reply', 'reaction.add', 'reaction.remove', 'card.update',
] as const;
export const TURN_CAPABILITIES = ['turn.input', 'turn.input.externalize'] as const;
/**
 * Feishu reads, not tied to an event either. `lark.read`: the plugin may read
 * Feishu through the host in the rule's chats. `lark.read.serve`: the host
 * routes its own reads in those chats to the plugin, which answers them in
 * Feishu's shape. `lark.read.doc_titles`: the plugin may ask for the titles of
 * the documents linked in a message of those chats (the host finds the links;
 * the plugin never names a document). `lark.read.documents` separately allows
 * Wiki node, Docx metadata and raw text reads bound to a live chat message.
 */
export const LARK_READ_CAPABILITIES = ['lark.read', 'lark.read.serve', 'lark.read.doc_titles', 'lark.read.documents'] as const;
const UNBOUND_CAPABILITIES: readonly string[] = [...TURN_CAPABILITIES, ...LARK_READ_CAPABILITIES];
export const PLUGIN_CAPABILITIES = [...EVENT_CAPABILITIES, ...TURN_CAPABILITIES, ...LARK_READ_CAPABILITIES] as const;
export type PluginCapability = typeof PLUGIN_CAPABILITIES[number];

/** Capabilities a plugin may exercise by answering an event with a proposal. */
export const PROPOSAL_CAPABILITIES = [
  'turn.start', 'message.send', 'message.reply', 'reaction.add', 'reaction.remove', 'card.update',
] as const satisfies readonly PluginCapability[];
export type ProposalCapability = typeof PROPOSAL_CAPABILITIES[number];

export type ScopeIds = 'all' | string[];

export interface GrantScope {
  chats?: ScopeIds;
  /** Removed from `chats`, including from `"all"`. */
  exceptChats?: string[];
  documents?: ScopeIds;
  meetings?: ScopeIds;
  /** Webhook connectors whose ingress events this rule covers. */
  connectors?: string[];
  /** Events the host could not attribute to a chat, document or meeting. */
  unresolved?: true;
}

export interface PluginGrantRule {
  events: string[];
  scope: GrantScope;
  capabilities: PluginCapability[];
}

export type PluginGrant = PluginGrantRule[];

/** Where a permission is checked: an event, or a turn in a chat. */
export interface GrantTarget {
  type?: string;
  scope: { kind: 'chat'; id: string } | { kind: 'document' | 'meeting'; id: string } | { kind: 'unresolved' };
  /** Set for webhook ingress; the rule must name this connector. */
  connectorId?: string;
}

const MAX_RULES = 32;
const MAX_IDS = 4096;

/** One validator for every scope ID (chat, document, meeting, connector). */
export function isScopeId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

function readIds(raw: unknown, allowAll: boolean): ScopeIds | undefined | null {
  if (raw === undefined) return undefined;
  if (allowAll && raw === 'all') return 'all';
  if (!Array.isArray(raw) || raw.length > MAX_IDS || !raw.every(isScopeId)) return null;
  return [...new Set(raw)];
}

function readScope(raw: unknown): GrantScope | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  const known = new Set(['chats', 'exceptChats', 'documents', 'meetings', 'connectors', 'unresolved']);
  if (Object.keys(value).some(key => !known.has(key))) return;
  const scope: GrantScope = {};
  for (const key of ['chats', 'documents', 'meetings'] as const) {
    const ids = readIds(value[key], true);
    if (ids === null) return;
    if (ids !== undefined) scope[key] = ids;
  }
  for (const key of ['exceptChats', 'connectors'] as const) {
    const ids = readIds(value[key], false);
    if (ids === null) return;
    if (ids !== undefined) scope[key] = ids as string[];
  }
  if (value.unresolved !== undefined && value.unresolved !== true) return;
  if (value.unresolved === true) scope.unresolved = true;
  return scope;
}

/**
 * Parse one rule. Anything malformed rejects the whole rule: a grant must not
 * end up wider or narrower than the operator wrote.
 */
export function readGrantRule(raw: unknown, isEventType: (type: unknown) => boolean): PluginGrantRule | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !['events', 'scope', 'capabilities'].includes(key))) return;
  const events = value.events === undefined ? [] : value.events;
  if (!Array.isArray(events) || events.length > 64 || !events.every(isEventType)) return;
  const capabilities = value.capabilities;
  if (!Array.isArray(capabilities) || !capabilities.length
    || !capabilities.every(cap => (PLUGIN_CAPABILITIES as readonly unknown[]).includes(cap))) return;
  const caps = [...new Set(capabilities as PluginCapability[])];
  const needsEvents = caps.some(cap => (EVENT_CAPABILITIES as readonly string[]).includes(cap));
  if (needsEvents && !events.length) return;
  const scope = readScope(value.scope);
  if (!scope) return;
  return { events: [...new Set(events as string[])], scope, capabilities: caps };
}

export interface GrantProblem { pluginId: string; rule?: number }

export function readPluginGrants(
  raw: unknown, isEventType: (type: unknown) => boolean, problems: GrantProblem[] = [],
): Record<string, PluginGrant> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const grants = Object.entries(raw).flatMap(([pluginId, value]) => {
    if (!isValidPluginId(pluginId) || !Array.isArray(value) || value.length > MAX_RULES) {
      problems.push({ pluginId });
      return [];
    }
    const rules = value.flatMap((entry, index) => {
      const rule = readGrantRule(entry, isEventType);
      if (!rule) problems.push({ pluginId, rule: index });
      return rule ? [rule] : [];
    });
    return rules.length ? [[pluginId, rules] as const] : [];
  });
  if (grants.length) return Object.fromEntries(grants);
}

function idsContain(ids: ScopeIds | undefined, id: string): boolean {
  return ids === 'all' || ids?.includes(id) === true;
}

export function scopeContains(scope: GrantScope, target: GrantTarget): boolean {
  if (target.connectorId !== undefined && scope.connectors?.includes(target.connectorId) !== true) return false;
  const where = target.scope;
  switch (where.kind) {
    case 'unresolved': return scope.unresolved === true;
    case 'chat': return idsContain(scope.chats, where.id) && scope.exceptChats?.includes(where.id) !== true;
    case 'document': return idsContain(scope.documents, where.id);
    case 'meeting': return idsContain(scope.meetings, where.id);
  }
}

function ruleCovers(rule: PluginGrantRule, capability: PluginCapability, target: GrantTarget): boolean {
  return rule.capabilities.includes(capability)
    && (target.type === undefined
      ? UNBOUND_CAPABILITIES.includes(capability)
      : rule.events.includes(target.type))
    && scopeContains(rule.scope, target);
}

export function grantAllows(grant: PluginGrant | undefined, capability: PluginCapability, target: GrantTarget): boolean {
  return !!grant?.some(rule => ruleCovers(rule, capability, target));
}

/** Event types that some rule grants this capability for, in any scope. */
export function grantedTypes(grant: PluginGrant | undefined, capability: PluginCapability): Set<string> {
  return new Set((grant ?? []).filter(rule => rule.capabilities.includes(capability)).flatMap(rule => rule.events));
}

/** Whether some rule could grant the capability for this type in some chat. */
export function grantReachesChats(grant: PluginGrant | undefined, capability: PluginCapability, type: string): boolean {
  return !!grant?.some(rule => rule.capabilities.includes(capability) && rule.events.includes(type)
    && (rule.scope.chats === 'all' || !!rule.scope.chats?.length));
}

/** Whether some rule grants this turn capability anywhere at all. */
export function grantHasCapability(grant: PluginGrant | undefined, capability: PluginCapability): boolean {
  return !!grant?.some(rule => rule.capabilities.includes(capability));
}
