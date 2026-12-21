import { authorizeSessionScopedIpc } from './daemon-ipc-session-auth.js';
import type { DaemonSession } from './types.js';
import type { VcMeetingLiveManagedOrigin } from '../services/vc-meeting-send-policy.js';

export type SessionScopeKind =
  | 'chat'
  | 'thread'
  | 'p2p'
  | 'private_virtual'
  | 'private_lane'
  | 'assistant'
  | 'receiver';

export type ExecutionPhase = 'running' | 'waiting' | 'idle';

export interface ActiveExecutionView {
  readonly sessionId: string;
  readonly appId: string;
  readonly workerGeneration: number;
  readonly turnId: string;
  readonly dispatchAttempt?: number;
  readonly phase: ExecutionPhase;
  readonly appendable: boolean;
  readonly executionKey: string;
}

export interface SessionAuthorityOriginClaim {
  readonly capability?: string;
  readonly turnId?: string;
  readonly dispatchAttempt?: number;
  readonly workerGeneration?: number;
}

export interface SessionAuthorityPeerAttestation {
  readonly sessionId: string;
  readonly workerGeneration: number;
  readonly capability: string;
  readonly turnId: string;
  readonly dispatchAttempt?: number;
}

export interface SessionAuthorityRequest {
  readonly pathSessionId?: string;
  readonly bodySessionId?: string;
  readonly claimedAppId?: string;
  readonly claimedInstallationKey?: string;
  readonly claimedTenantKey?: string;
  /** Ignored whenever a sessionId or managed context clue is present. */
  readonly trustedHost?: boolean;
  readonly allowReceiver?: boolean;
  readonly hasManagedContextClue?: boolean;
  readonly originClaim?: SessionAuthorityOriginClaim;
  /**
   * Daemon-verified loopback peer-lineage attestation for non-isolated host
   * sessions that have no rotating capability transport file. Used ONLY when
   * `originClaim` is completely absent and `live.originChannelId` is unset.
   */
  readonly peerAttestation?: SessionAuthorityPeerAttestation;
}

export function sameLiveExecutionOrigin(
  a: { capability?: string; turnId?: string; dispatchAttempt?: number; originChannelId?: string } | undefined,
  b: { capability?: string; turnId?: string; dispatchAttempt?: number; originChannelId?: string } | undefined,
): boolean {
  if (!a || !b) return false;
  return a.capability === b.capability
    && a.turnId === b.turnId
    && a.dispatchAttempt === b.dispatchAttempt
    && a.originChannelId === b.originChannelId;
}

export interface SessionAuthorityBot {
  readonly appId: string;
  readonly installationKey?: string;
  readonly tenantKey?: string;
  readonly multiTenant?: boolean;
}

export interface SessionAuthorityRegistry {
  readonly findActiveBySessionId: (sessionId: string) => DaemonSession | undefined;
  readonly activeSessions: ReadonlyMap<string, DaemonSession>;
  readonly activeSessionKey: (ds: DaemonSession) => string;
  readonly resolveInstallationKey?: (appId: string, ds?: DaemonSession) => string | undefined;
  readonly resolveTenantKey?: (appId: string, installationKey: string, ds?: DaemonSession) => string | undefined;
  readonly resolveSpaceKey?: (ds: DaemonSession) => string | undefined;
  readonly isMultiTenantApp?: (appId: string) => boolean;
}

export interface ProjectedSessionScope {
  readonly installationKey: string;
  readonly tenantKey: string;
  readonly appId: string;
  readonly sessionId: string;
  readonly scopeKind: SessionScopeKind;
  readonly chatId: string;
  readonly rootMessageId: string | null;
  readonly spaceKey: string;
  readonly workingDir?: string;
  readonly isAssistant: boolean;
}

export class SessionAuthorityError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 503;
  readonly code: string;

  constructor(status: 400 | 403 | 404 | 409 | 503, code: string, message: string) {
    super(message);
    this.name = 'SessionAuthorityError';
    this.status = status;
    this.code = code;
  }
}

export interface SessionAuthority {
  readonly kind: 'session-authority';
  readonly sessionId: string;
  readonly installationKey: string;
  readonly tenantKey: string;
  readonly appId: string;
  readonly scopeKind: SessionScopeKind;
  readonly chatId: string;
  readonly rootMessageId: string | null;
  readonly spaceKey: string;
  readonly workerGeneration: number;
  readonly turnId: string;
  readonly dispatchAttempt?: number;
  readonly workingDir?: string;
  readonly isAssistant: boolean;
  toJSON(): never;
}

interface InternalAuthorityState {
  readonly registry: SessionAuthorityRegistry;
  readonly ds: DaemonSession;
  readonly worker: DaemonSession['worker'];
  readonly capability: string;
  readonly sessionId: string;
  readonly installationKey: string;
  readonly tenantKey: string;
  readonly appId: string;
  readonly scopeKind: SessionScopeKind;
  readonly chatId: string;
  readonly rootMessageId: string | null;
  readonly spaceKey: string;
  readonly workerGeneration: number;
  readonly turnId: string;
  readonly dispatchAttempt: number | undefined;
  readonly workingDir: string | undefined;
  readonly isAssistant: boolean;
}

const authorityState = new WeakMap<SessionAuthority, InternalAuthorityState>();
const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

function isValidGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidAttempt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCleanId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function normalizeExecutionKey(turnId: string, dispatchAttempt: number | undefined): string {
  return dispatchAttempt === undefined ? turnId : `${turnId}#${dispatchAttempt}`;
}

function isWorkerAlive(worker: DaemonSession['worker'] | undefined | null): boolean {
  if (!worker) return false;
  if (worker.killed) return false;
  if (worker.connected === false) return false;
  if (worker.exitCode !== null && worker.exitCode !== undefined) return false;
  return true;
}

function isCapabilityRevoked(
  ds: DaemonSession,
  workerGeneration: number,
  capability: string,
  turnId: string,
  dispatchAttempt: number | undefined,
): boolean {
  const revoked = ds.revokedManagedOriginCapabilities;
  if (revoked && revoked.workerGeneration === workerGeneration && revoked.tokens.has(capability)) {
    return true;
  }
  const order = ds.managedTurnOriginContractOrder;
  if (order && order.workerGeneration === workerGeneration) {
    const pub = order.publications.get(normalizeExecutionKey(turnId, dispatchAttempt))
      ?? order.publications.get(turnId);
    if (pub && pub.capability === capability && pub.revokedSequence !== undefined) {
      return true;
    }
    if (order.current) {
      if (order.current.capability !== capability
        || order.current.turnId !== turnId
        || order.current.dispatchAttempt !== dispatchAttempt) {
        return true;
      }
    }
  }
  return false;
}

function deriveScopeKind(ds: DaemonSession): SessionScopeKind {
  if (ds.session.vcMeetingReceiver) return 'receiver';
  if (ds.session.assistantOwnerOpenId) return 'assistant';
  if (ds.session.principalLane) return 'private_lane';
  if (ds.chatId.startsWith('schedule-private:')) return 'private_virtual';
  if (ds.session.chatType === 'p2p') return 'p2p';
  if (ds.session.scope === 'chat') return 'chat';
  return 'thread';
}

function deriveAuthoritativeRoot(ds: DaemonSession, scopeKind: SessionScopeKind): string | null {
  if (scopeKind === 'chat' || scopeKind === 'p2p' || scopeKind === 'private_virtual') {
    return null;
  }
  const root = ds.session.rootMessageId;
  return isCleanId(root) ? root : null;
}

function deriveSpaceKey(
  ds: DaemonSession,
  registry: SessionAuthorityRegistry,
  installationKey: string,
  appId: string,
  scopeKind: SessionScopeKind,
): string {
  const resolved = registry.resolveSpaceKey?.(ds);
  if (isCleanId(resolved)) return resolved;
  if (ds.session.assistantOwnerOpenId) {
    return `assistant:${installationKey}:${appId}:${ds.session.assistantOwnerOpenId}`;
  }
  if (ds.session.principalLane) {
    const laneKey = JSON.stringify([
      ds.session.principalLane.laneId,
      ds.session.principalLane.sourceSessionId,
      ds.session.principalLane.routingAnchor,
    ]);
    return `lane:${installationKey}:${appId}:${laneKey}`;
  }
  if (ds.session.vcMeetingReceiver) {
    return `receiver:${installationKey}:${appId}:${ds.session.sessionId}`;
  }
  if (scopeKind === 'private_virtual') {
    return `private-virtual:${installationKey}:${appId}:${ds.chatId}`;
  }
  return `default:${installationKey}:${appId}:${ds.chatId}`;
}

function resolveInstallationAndTenant(
  ds: DaemonSession,
  registry: SessionAuthorityRegistry,
  thisBot: SessionAuthorityBot,
): { installationKey: string; tenantKey: string } {
  const resolvedInstall = registry.resolveInstallationKey?.(thisBot.appId, ds)
    ?? thisBot.installationKey;
  const multiTenant = Boolean(thisBot.multiTenant || registry.isMultiTenantApp?.(thisBot.appId));
  if (multiTenant && !isCleanId(resolvedInstall)) {
    throw new SessionAuthorityError(
      403,
      'installation_ambiguous',
      'multi-tenant app requires an explicit installation binding',
    );
  }
  const installationKey = isCleanId(resolvedInstall) ? resolvedInstall : thisBot.appId;
  const resolvedTenant = registry.resolveTenantKey?.(thisBot.appId, installationKey, ds)
    ?? thisBot.tenantKey
    ?? installationKey;
  return { installationKey, tenantKey: resolvedTenant };
}

export function detectManagedSessionClue(input: {
  pathSessionId?: string;
  bodySessionId?: string;
  hasManagedContextClue?: boolean;
  originClaim?: SessionAuthorityOriginClaim;
  env?: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (input.pathSessionId !== undefined || input.bodySessionId !== undefined) return true;
  if (input.hasManagedContextClue) return true;
  if (input.originClaim?.capability || input.originClaim?.turnId || input.originClaim?.dispatchAttempt !== undefined) {
    return true;
  }
  const env = input.env;
  if (!env) return false;
  return Boolean(
    env.BOTMUX_SESSION_ID
    || env.BOTMUX_MANAGED_ORIGIN_CAPABILITY
    || env.BOTMUX_TURN_ID
    || env.BOTMUX_ORIGIN_CHANNEL_ID
    || env.BOTMUX_RELAY_SESSION_ID,
  );
}

export function isHostOnlyMode(input: {
  hostMode?: boolean;
  hmacVerified?: boolean;
  appIdMatchesDaemon?: boolean;
  hasManagedContextClue?: boolean;
  pathSessionId?: string;
  bodySessionId?: string;
  originClaim?: SessionAuthorityOriginClaim;
  env?: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (!input.hostMode || !input.hmacVerified || !input.appIdMatchesDaemon) return false;
  if (detectManagedSessionClue(input)) return false;
  return true;
}

export function requireSessionAuthority(
  request: SessionAuthorityRequest,
  registry: SessionAuthorityRegistry,
  thisBot: SessionAuthorityBot,
): SessionAuthority {
  if (request.pathSessionId !== undefined && typeof request.pathSessionId !== 'string') {
    throw new SessionAuthorityError(400, 'invalid_session_id', 'invalid path sessionId');
  }
  if (request.bodySessionId !== undefined && typeof request.bodySessionId !== 'string') {
    throw new SessionAuthorityError(400, 'invalid_session_id', 'invalid body sessionId');
  }
  if (request.pathSessionId !== undefined && request.bodySessionId !== undefined
    && request.pathSessionId !== request.bodySessionId) {
    throw new SessionAuthorityError(400, 'session_id_mismatch', 'path and body sessionId must match');
  }
  const sessionId = request.pathSessionId ?? request.bodySessionId;
  if (!isCleanId(sessionId)) {
    throw new SessionAuthorityError(403, 'origin_unproven', 'missing sessionId');
  }

  const ds = registry.findActiveBySessionId(sessionId);
  if (!ds || ds.session.sessionId !== sessionId || ds.session.status !== 'active'
    || registry.activeSessions.get(registry.activeSessionKey(ds)) !== ds) {
    throw new SessionAuthorityError(403, 'origin_unproven', 'session is not active');
  }

  if (!isCleanId(thisBot.appId) || ds.larkAppId !== thisBot.appId) {
    throw new SessionAuthorityError(403, 'scope_mismatch', 'session app does not match daemon app');
  }
  if (request.claimedAppId !== undefined && request.claimedAppId !== thisBot.appId) {
    throw new SessionAuthorityError(403, 'scope_mismatch', 'claimed app does not match daemon app');
  }

  const { installationKey, tenantKey } = resolveInstallationAndTenant(ds, registry, thisBot);
  if (request.claimedInstallationKey !== undefined && request.claimedInstallationKey !== installationKey) {
    throw new SessionAuthorityError(403, 'tenant_mismatch', 'installation binding mismatch');
  }
  if (request.claimedTenantKey !== undefined && request.claimedTenantKey !== tenantKey) {
    throw new SessionAuthorityError(403, 'tenant_mismatch', 'tenant binding mismatch');
  }

  if (!isWorkerAlive(ds.worker)) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'worker is not live');
  }
  if (!isValidGeneration(ds.workerGeneration)) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'worker generation is invalid');
  }
  const workerGeneration = ds.workerGeneration;

  const claim = request.originClaim;
  if (claim?.workerGeneration !== undefined) {
    if (!isValidGeneration(claim.workerGeneration)) {
      throw new SessionAuthorityError(400, 'invalid_worker_generation', 'invalid workerGeneration');
    }
    if (claim.workerGeneration !== workerGeneration) {
      throw new SessionAuthorityError(409, 'session_generation_changed', 'worker generation changed');
    }
  }
  if (claim?.dispatchAttempt !== undefined && !isValidAttempt(claim.dispatchAttempt)) {
    throw new SessionAuthorityError(400, 'invalid_dispatch_attempt', 'invalid dispatchAttempt');
  }

  const live = ds.managedTurnOrigin;
  if (!live || !isCleanId(live.capability) || !isCleanId(live.turnId)) {
    throw new SessionAuthorityError(
      claim?.capability ? 409 : 403,
      claim?.capability ? 'session_execution_stale' : 'origin_unproven',
      'session has no live execution authority',
    );
  }
  if (live.dispatchAttempt !== undefined && !isValidAttempt(live.dispatchAttempt)) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'live dispatchAttempt is invalid');
  }
  const hasOriginClaim = claim !== undefined && (
    claim.capability !== undefined
    || claim.turnId !== undefined
    || claim.dispatchAttempt !== undefined
    || claim.workerGeneration !== undefined
  );
  if (!hasOriginClaim) {
    if (ds.session.vcMeetingReceiver && !request.allowReceiver) {
      throw new SessionAuthorityError(403, 'managed_action_required', 'receiver session cannot run this action');
    }
    const peer = request.peerAttestation;
    if (!peer) {
      throw new SessionAuthorityError(403, 'origin_unproven', 'missing rotating capability');
    }
    if (live.originChannelId) {
      throw new SessionAuthorityError(403, 'origin_unproven', 'channel-bound session requires rotating capability');
    }
    if (peer.sessionId !== sessionId
      || peer.workerGeneration !== workerGeneration
      || peer.capability !== live.capability
      || peer.turnId !== live.turnId
      || peer.dispatchAttempt !== live.dispatchAttempt) {
      throw new SessionAuthorityError(409, 'session_execution_stale', 'peer execution tuple mismatch');
    }
  } else {
    if (!claim.capability || !isCleanId(claim.capability)) {
      throw new SessionAuthorityError(403, 'origin_unproven', 'missing rotating capability');
    }
    if (!claim.turnId || !isCleanId(claim.turnId)) {
      throw new SessionAuthorityError(403, 'origin_unproven', 'missing execution turnId');
    }

    // Always pass trustedHost=false whenever a sessionId is present (§1.1 #3).
    const liveOrigin: VcMeetingLiveManagedOrigin = {
      capability: live.capability,
      turnId: live.turnId,
      dispatchAttempt: live.dispatchAttempt,
    };
    const ipcAuth = authorizeSessionScopedIpc({
      trustedHost: false,
      sessionExists: true,
      receiverSession: Boolean(ds.session.vcMeetingReceiver),
      allowReceiver: Boolean(request.allowReceiver),
      sessionId,
      liveOrigin,
      claimedCapability: claim.capability,
      claimedTurnId: claim.turnId,
      claimedDispatchAttempt: claim.dispatchAttempt,
    });
    if (!ipcAuth.ok) {
      if (ipcAuth.error === 'managed_action_required') {
        throw new SessionAuthorityError(403, 'managed_action_required', 'receiver session cannot run this action');
      }
      throw new SessionAuthorityError(409, 'session_execution_stale', 'origin capability does not match live execution');
    }

    // authorizeSessionScopedIpc only compares capability; verify exact tuple too.
    if (claim.turnId !== live.turnId || claim.dispatchAttempt !== live.dispatchAttempt) {
      throw new SessionAuthorityError(409, 'session_execution_stale', 'execution tuple mismatch');
    }
  }
  if (isCapabilityRevoked(ds, workerGeneration, live.capability, live.turnId, live.dispatchAttempt)) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'execution capability revoked');
  }

  const scopeKind = deriveScopeKind(ds);
  const rootMessageId = deriveAuthoritativeRoot(ds, scopeKind);
  const spaceKey = deriveSpaceKey(ds, registry, installationKey, thisBot.appId, scopeKind);
  const workingDir = ds.workingDir ?? ds.session.workingDir;
  const isAssistant = Boolean(ds.session.assistantOwnerOpenId);

  const handle: SessionAuthority = Object.freeze({
    kind: 'session-authority' as const,
    sessionId,
    installationKey,
    tenantKey,
    appId: thisBot.appId,
    scopeKind,
    chatId: ds.chatId,
    rootMessageId,
    spaceKey,
    workerGeneration,
    turnId: live.turnId,
    ...(live.dispatchAttempt !== undefined ? { dispatchAttempt: live.dispatchAttempt } : {}),
    ...(workingDir ? { workingDir } : {}),
    isAssistant,
    toJSON(): never {
      throw new TypeError('SessionAuthority cannot be serialized');
    },
    [INSPECT_CUSTOM](): string {
      return '[SessionAuthority]';
    },
  } as SessionAuthority);

  authorityState.set(handle, {
    registry,
    ds,
    worker: ds.worker,
    capability: live.capability,
    sessionId,
    installationKey,
    tenantKey,
    appId: thisBot.appId,
    scopeKind,
    chatId: ds.chatId,
    rootMessageId,
    spaceKey,
    workerGeneration,
    turnId: live.turnId,
    dispatchAttempt: live.dispatchAttempt,
    workingDir,
    isAssistant,
  });

  return handle;
}

export function assertSessionCurrent(snapshot: SessionAuthority): void {
  const state = authorityState.get(snapshot);
  if (!state) {
    throw new SessionAuthorityError(403, 'origin_unproven', 'unrecognized SessionAuthority handle');
  }
  const { registry, ds } = state;
  if (registry.findActiveBySessionId(state.sessionId) !== ds
    || registry.activeSessions.get(registry.activeSessionKey(ds)) !== ds
    || ds.session.status !== 'active') {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'session is no longer active');
  }
  if (ds.worker !== state.worker || !isWorkerAlive(ds.worker)) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'worker changed or exited');
  }
  if (ds.workerGeneration !== state.workerGeneration) {
    throw new SessionAuthorityError(409, 'session_generation_changed', 'worker generation changed');
  }
  if (ds.larkAppId !== state.appId || ds.chatId !== state.chatId) {
    throw new SessionAuthorityError(409, 'session_scope_changed', 'session app or chat changed');
  }
  const scopeKind = deriveScopeKind(ds);
  const rootMessageId = deriveAuthoritativeRoot(ds, scopeKind);
  if (scopeKind !== state.scopeKind || rootMessageId !== state.rootMessageId) {
    throw new SessionAuthorityError(409, 'session_scope_changed', 'session scope changed');
  }
  const spaceKey = deriveSpaceKey(ds, registry, state.installationKey, state.appId, scopeKind);
  if (spaceKey !== state.spaceKey) {
    throw new SessionAuthorityError(409, 'session_scope_changed', 'session space changed');
  }
  const live = ds.managedTurnOrigin;
  if (!live
    || live.capability !== state.capability
    || live.turnId !== state.turnId
    || live.dispatchAttempt !== state.dispatchAttempt) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'live execution origin changed');
  }
  if (isCapabilityRevoked(ds, state.workerGeneration, state.capability, state.turnId, state.dispatchAttempt)) {
    throw new SessionAuthorityError(409, 'session_execution_stale', 'live execution origin revoked');
  }
}

export function projectSessionScope(snapshot: SessionAuthority): ProjectedSessionScope {
  const state = authorityState.get(snapshot);
  if (!state) {
    throw new SessionAuthorityError(403, 'origin_unproven', 'unrecognized SessionAuthority handle');
  }
  return Object.freeze({
    installationKey: state.installationKey,
    tenantKey: state.tenantKey,
    appId: state.appId,
    sessionId: state.sessionId,
    scopeKind: state.scopeKind,
    chatId: state.chatId,
    rootMessageId: state.rootMessageId,
    spaceKey: state.spaceKey,
    ...(state.workingDir ? { workingDir: state.workingDir } : {}),
    isAssistant: state.isAssistant,
  });
}

/**
 * Secret-free live execution view for routing and busy/append decisions.
 * Never reads `activeInteractiveTurn`, prewrite staging, or policy-only origins.
 */
export function activeExecution(ds: DaemonSession | undefined | null): ActiveExecutionView | undefined {
  if (!ds || ds.session.status !== 'active' || !isWorkerAlive(ds.worker)) return undefined;
  if (!isValidGeneration(ds.workerGeneration)) return undefined;
  const published = ds.activeExecutionState;
  if (published && published.workerGeneration === ds.workerGeneration) {
    if (published.phase === 'idle') return undefined;
    if (!isCleanId(published.turnId)) return undefined;
    return Object.freeze({
      sessionId: ds.session.sessionId,
      appId: ds.larkAppId,
      workerGeneration: published.workerGeneration,
      turnId: published.turnId,
      ...(published.dispatchAttempt !== undefined ? { dispatchAttempt: published.dispatchAttempt } : {}),
      phase: published.phase,
      appendable: published.phase === 'running' && published.appendable,
      executionKey: normalizeExecutionKey(published.turnId, published.dispatchAttempt),
    });
  }
  const live = ds.managedTurnOrigin;
  if (!live || !isCleanId(live.capability) || !isCleanId(live.turnId)) return undefined;
  if (isCapabilityRevoked(ds, ds.workerGeneration, live.capability, live.turnId, live.dispatchAttempt)) {
    return undefined;
  }
  const heldForBackground = ds.cotHeldForBackground?.turnId === live.turnId
    && ds.cotHeldForBackground.dispatchAttempt === live.dispatchAttempt;
  const terminated = ds.lastTurnTerminalTurnId === live.turnId
    && ds.lastTurnTerminalDispatchAttempt === live.dispatchAttempt;
  if (terminated && !heldForBackground) return undefined;
  const phase: ExecutionPhase = heldForBackground ? 'waiting' : 'running';
  return Object.freeze({
    sessionId: ds.session.sessionId,
    appId: ds.larkAppId,
    workerGeneration: ds.workerGeneration,
    turnId: live.turnId,
    ...(live.dispatchAttempt !== undefined ? { dispatchAttempt: live.dispatchAttempt } : {}),
    phase,
    appendable: phase === 'running',
    executionKey: normalizeExecutionKey(live.turnId, live.dispatchAttempt),
  });
}
