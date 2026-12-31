import { describe, expect, it } from 'vitest';
import {
  activeExecution,
  assertSessionCurrent,
  detectManagedSessionClue,
  isHostOnlyMode,
  projectSessionScope,
  requireSessionAuthority,
  SessionAuthorityError,
  type SessionAuthorityRegistry,
} from '../src/core/session-authority.js';
import type { DaemonSession } from '../src/core/types.js';

function makeSession(overrides: Partial<DaemonSession> = {}): {
  ds: DaemonSession;
  registry: SessionAuthorityRegistry;
  activeSessions: Map<string, DaemonSession>;
} {
  const ds = {
    larkAppId: 'cli_bot_a',
    chatId: 'oc_chat_1',
    workerGeneration: 3,
    workingDir: '/work/repo',
    worker: { pid: 42, killed: false, connected: true, exitCode: null },
    session: {
      sessionId: 'sess-1',
      status: 'active',
      chatType: 'group',
      scope: 'thread',
      rootMessageId: 'om_root_1',
      workingDir: '/work/repo',
    },
    managedTurnOrigin: {
      capability: 'cap-live-1',
      turnId: 'turn-live-1',
      dispatchAttempt: 2,
    },
    ...overrides,
  } as unknown as DaemonSession;
  const activeSessions = new Map<string, DaemonSession>([
    [`${ds.larkAppId}:${ds.session.sessionId}`, ds],
  ]);
  const registry: SessionAuthorityRegistry = {
    findActiveBySessionId: (id) => (id === ds.session.sessionId ? ds : undefined),
    activeSessions,
    activeSessionKey: (item) => `${item.larkAppId}:${item.session.sessionId}`,
  };
  return { ds, registry, activeSessions };
}

describe('session-authority', () => {
  it('refuses an in-process CLI timer between turns even with the previous peer attestation', () => {
    const { registry, ds } = makeSession();
    const peerAttestation = { sessionId: 'sess-1', workerGeneration: 3, ...ds.managedTurnOrigin! };
    ds.managedTurnOrigin = undefined;
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', peerAttestation }, registry, { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'origin_unproven' }));
  });

  it('mints an unserializable, secret-free SessionAuthority and revalidates it', () => {
    const { registry } = makeSession();
    const auth = requireSessionAuthority(
      {
        pathSessionId: 'sess-1',
        bodySessionId: 'sess-1',
        originClaim: {
          capability: 'cap-live-1',
          turnId: 'turn-live-1',
          dispatchAttempt: 2,
          workerGeneration: 3,
        },
      },
      registry,
      { appId: 'cli_bot_a', installationKey: 'inst-1', tenantKey: 'tenant-1' },
    );

    expect(auth.sessionId).toBe('sess-1');
    expect(auth.appId).toBe('cli_bot_a');
    expect(auth.installationKey).toBe('inst-1');
    expect(auth.tenantKey).toBe('tenant-1');
    expect(auth.rootMessageId).toBe('om_root_1');
    expect(auth.scopeKind).toBe('thread');
    expect('capability' in auth).toBe(false);
    expect('trustedCaller' in auth).toBe(false);
    expect('callerOpenId' in auth).toBe(false);
    expect(() => JSON.stringify(auth)).toThrow(TypeError);
    expect(() => assertSessionCurrent(auth)).not.toThrow();

    const scope = projectSessionScope(auth);
    expect(scope.chatId).toBe('oc_chat_1');
    expect('capability' in scope).toBe(false);
  });

  it('never lets trustedHost bypass session verification when sessionId is present', () => {
    const { registry } = makeSession();
    expect(() => requireSessionAuthority(
      {
        pathSessionId: 'sess-1',
        trustedHost: true,
        originClaim: { capability: 'wrong', turnId: 'turn-live-1', dispatchAttempt: 2 },
      },
      registry,
      { appId: 'cli_bot_a' },
    )).toThrow(SessionAuthorityError);
  });

  it('rejects missing/mismatched sessionId, app, installation, tenant, and ambiguous multi-tenant apps', () => {
    const { registry } = makeSession();
    const claim = { capability: 'cap-live-1', turnId: 'turn-live-1', dispatchAttempt: 2 };

    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', bodySessionId: 'sess-2', originClaim: claim },
      registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 400, code: 'session_id_mismatch' }));

    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: claim },
      registry,
      { appId: 'cli_bot_b' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'scope_mismatch' }));

    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: claim },
      registry,
      { appId: 'cli_bot_a', multiTenant: true },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'installation_ambiguous' }));

    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', claimedTenantKey: 'tenant-other', originClaim: claim },
      registry,
      { appId: 'cli_bot_a', installationKey: 'inst-1', tenantKey: 'tenant-1' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'tenant_mismatch' }));
  });

  it('rejects policy-only origin, missing attempt equality, revoked capabilities, and receiver sessions', () => {
    const policyOnly = makeSession({
      managedTurnOrigin: { capability: 'cap-live-1', policyCapability: 'policy-1' },
    });
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: { capability: 'cap-live-1', turnId: 'turn-1' } },
      policyOnly.registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ code: 'session_execution_stale' }));

    const live = makeSession();
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: { capability: 'cap-live-1', turnId: 'turn-live-1' } },
      live.registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 409, code: 'session_execution_stale' }));

    const revoked = makeSession({
      revokedManagedOriginCapabilities: { workerGeneration: 3, tokens: new Set(['cap-live-1']) },
    });
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: { capability: 'cap-live-1', turnId: 'turn-live-1', dispatchAttempt: 2 } },
      revoked.registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 409 }));

    const receiver = makeSession();
    (receiver.ds.session as any).vcMeetingReceiver = { meetingId: 'm1' };
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: { capability: 'cap-live-1', turnId: 'turn-live-1', dispatchAttempt: 2 } },
      receiver.registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'managed_action_required' }));
  });

  it('rejects assertSessionCurrent after worker swap, generation bump, rotation, revoke, or scope change', () => {
    const claim = { capability: 'cap-live-1', turnId: 'turn-live-1', dispatchAttempt: 2 };
    const { ds, registry } = makeSession();
    const auth = requireSessionAuthority({ pathSessionId: 'sess-1', originClaim: claim }, registry, { appId: 'cli_bot_a' });

    ds.worker = { ...ds.worker } as DaemonSession['worker'];
    expect(() => assertSessionCurrent(auth)).toThrowError(expect.objectContaining({ status: 409 }));

    const b = makeSession();
    const authB = requireSessionAuthority({ pathSessionId: 'sess-1', originClaim: claim }, b.registry, { appId: 'cli_bot_a' });
    b.ds.workerGeneration = 4;
    expect(() => assertSessionCurrent(authB)).toThrowError(expect.objectContaining({ status: 409, code: 'session_generation_changed' }));

    const c = makeSession();
    const authC = requireSessionAuthority({ pathSessionId: 'sess-1', originClaim: claim }, c.registry, { appId: 'cli_bot_a' });
    c.ds.chatId = 'oc_chat_2';
    expect(() => assertSessionCurrent(authC)).toThrowError(expect.objectContaining({ status: 409, code: 'session_scope_changed' }));

    const d = makeSession();
    const authD = requireSessionAuthority({ pathSessionId: 'sess-1', originClaim: claim }, d.registry, { appId: 'cli_bot_a' });
    d.ds.managedTurnOrigin = { ...d.ds.managedTurnOrigin!, capability: 'cap-live-2' };
    expect(() => assertSessionCurrent(authD)).toThrowError(expect.objectContaining({ status: 409 }));

    const forged = { ...auth } as typeof auth;
    expect(() => assertSessionCurrent(forged)).toThrowError(expect.objectContaining({ status: 403 }));
  });

  it('isolates host-only mode from any managed context clue', () => {
    expect(detectManagedSessionClue({ env: { BOTMUX_SESSION_ID: 'sess-1' } })).toBe(true);
    expect(isHostOnlyMode({ hostMode: true, hmacVerified: true, appIdMatchesDaemon: true })).toBe(true);
    expect(isHostOnlyMode({
      hostMode: true,
      hmacVerified: true,
      appIdMatchesDaemon: true,
      env: { BOTMUX_MANAGED_ORIGIN_CAPABILITY: 'cap' },
    })).toBe(false);
    expect(isHostOnlyMode({
      hostMode: true,
      hmacVerified: true,
      appIdMatchesDaemon: true,
      pathSessionId: 'sess-1',
    })).toBe(false);
  });

  it('accepts daemon-verified peerAttestation only when originClaim is absent and session is non-channel-bound', () => {
    const { registry, ds } = makeSession();
    const peer = {
      sessionId: 'sess-1',
      workerGeneration: 3,
      capability: 'cap-live-1',
      turnId: 'turn-live-1',
      dispatchAttempt: 2,
    };

    const auth = requireSessionAuthority(
      { pathSessionId: 'sess-1', peerAttestation: peer },
      registry,
      { appId: 'cli_bot_a' },
    );
    expect(auth.turnId).toBe('turn-live-1');
    expect(() => assertSessionCurrent(auth)).not.toThrow();

    // Missing both originClaim and peerAttestation still fails closed.
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1' },
      registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'origin_unproven' }));

    // Explicit wrong/stale originClaim never falls back to peerAttestation.
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', originClaim: { capability: 'wrong', turnId: 'turn-live-1', dispatchAttempt: 2 }, peerAttestation: peer },
      registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 409, code: 'session_execution_stale' }));

    // Tuple mismatch in peerAttestation fails closed.
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', peerAttestation: { ...peer, turnId: 'turn-other' } },
      registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 409, code: 'session_execution_stale' }));

    // Channel-bound (isolated) sessions refuse peerAttestation fallback.
    const isolated = makeSession({
      managedTurnOrigin: {
        capability: 'cap-live-1',
        turnId: 'turn-live-1',
        dispatchAttempt: 2,
        originChannelId: 'a'.repeat(64),
      },
    });
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', peerAttestation: peer },
      isolated.registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'origin_unproven' }));

    // Receiver sessions refuse peerAttestation when allowReceiver is false.
    const receiver = makeSession();
    (receiver.ds.session as any).vcMeetingReceiver = { meetingId: 'm1' };
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', peerAttestation: peer },
      receiver.registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 403, code: 'managed_action_required' }));

    // Revoked capability still rejects peerAttestation.
    ds.revokedManagedOriginCapabilities = { workerGeneration: 3, tokens: new Set(['cap-live-1']) };
    expect(() => requireSessionAuthority(
      { pathSessionId: 'sess-1', peerAttestation: peer },
      registry,
      { appId: 'cli_bot_a' },
    )).toThrowError(expect.objectContaining({ status: 409, code: 'session_execution_stale' }));
  });

  it('computes activeExecution without looking at activeInteractiveTurn', () => {
    const idleWithLegacyInteractive = makeSession({
      managedTurnOrigin: undefined,
      activeInteractiveTurn: { turnId: 'human-1', caller: { senderType: 'user', requestUserOpenId: 'ou_1' } },
    });
    expect(activeExecution(idleWithLegacyInteractive.ds)).toBeUndefined();

    const liveNoCaller = makeSession({ activeInteractiveTurn: undefined });
    expect(activeExecution(liveNoCaller.ds)).toMatchObject({
      sessionId: 'sess-1',
      turnId: 'turn-live-1',
      dispatchAttempt: 2,
      phase: 'running',
      appendable: true,
      executionKey: 'turn-live-1#2',
    });

    const waitingBg = makeSession({
      lastTurnTerminalTurnId: 'turn-live-1',
      lastTurnTerminalDispatchAttempt: 2,
      cotHeldForBackground: { turnId: 'turn-live-1', dispatchAttempt: 2 },
    });
    expect(activeExecution(waitingBg.ds)).toMatchObject({ phase: 'waiting', appendable: false });

    const done = makeSession({
      lastTurnTerminalTurnId: 'turn-live-1',
      lastTurnTerminalDispatchAttempt: 2,
    });
    expect(activeExecution(done.ds)).toBeUndefined();
  });
});
