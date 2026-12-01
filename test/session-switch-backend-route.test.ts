// POST /api/sessions/:sessionId/switch-backend: the per-session opt-in for the
// tmux → hc cold-resume switch (`botmux session switch-backend`).
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as bots from '../src/bot-registry.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';

const HOST_SECRET = 'switch-backend-test-secret';
let handle: IpcServerHandle | null = null;

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  setIpcAuthSecret(null);
  setLarkAppId('');
  vi.restoreAllMocks();
});

function daemonSession(session: Record<string, unknown> = {}) {
  return {
    larkAppId: 'cli_a',
    worker: null,
    session: { sessionId: 's-mark', status: 'active', cliId: 'claude-code', backendType: 'tmux', suspendedColdResume: true, ...session },
  } as any;
}

async function post(enabled: unknown, signed = true): Promise<Response> {
  setIpcAuthSecret(HOST_SECRET);
  setLarkAppId('cli_a');
  handle ??= await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  const path = '/api/sessions/s-mark/switch-backend';
  const body = JSON.stringify({ enabled });
  const headers = signed
    ? daemonIpcAuthHeaders({ secret: HOST_SECRET, port: handle.port, method: 'POST', path, headers: { 'content-type': 'application/json' } })
    : { 'content-type': 'application/json' };
  return fetch(`http://127.0.0.1:${handle.port}${path}`, { method: 'POST', headers, body });
}

describe('POST /api/sessions/:sessionId/switch-backend', () => {
  it('marks and unmarks one suspended tmux Claude session and reports the bot gates', async () => {
    const ds = daemonSession();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    vi.spyOn(bots, 'getBot').mockReturnValue({ config: { larkAppId: 'cli_a', backendType: 'hc' } } as any);
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});

    const on = await post(true);
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({
      ok: true, sessionId: 's-mark', marked: true, backendType: 'tmux', suspended: true, workerLive: false,
      botBackendType: 'hc', botResumeFollowsBotBackend: false,
    });
    expect(ds.session.coldResumeBackendOptIn).toBe(true);
    expect(update).toHaveBeenCalledWith(ds.session);

    const off = await post(false);
    expect(await off.json()).toMatchObject({ ok: true, marked: false });
    expect(ds.session.coldResumeBackendOptIn).toBeUndefined();
  });

  it.each([
    ['codex', { cliId: 'codex' }],
    ['hc already', { backendType: 'hc' }],
  ])('refuses to mark an ineligible session: %s', async (_name, over) => {
    const ds = daemonSession(over);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    vi.spyOn(bots, 'getBot').mockReturnValue({ config: { larkAppId: 'cli_a', backendType: 'hc' } } as any);
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const res = await post(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'not_eligible' });
    expect(ds.session.coldResumeBackendOptIn).toBeUndefined();
    expect(update).not.toHaveBeenCalled();
  });

  it('requires the trusted host and a boolean', async () => {
    const ds = daemonSession();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const update = vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    expect((await post(true, false)).status).not.toBe(200);
    expect((await post('yes')).status).toBe(400);
    expect(update).not.toHaveBeenCalled();
    expect(ds.session.coldResumeBackendOptIn).toBeUndefined();
  });
});
