import { existsSync } from 'node:fs';
import { hcCoreAbsent } from '../adapters/backend/hc/core.js';
import { managedTmuxCandidateSockets, normaliseTmuxSocketName, preferredManagedTmuxSocket } from '../adapters/backend/tmux-socket.js';
import { resolveTmuxSocketRoot, TMUX_DEFAULT_SOCKET_ROOT } from '../adapters/backend/tmux-socket-root.js';
import type { PersistentBackendTarget, SessionProbe } from '../adapters/backend/types.js';
import type { Session } from '../types.js';
import { probePersistentBackendTarget } from './persistent-backend.js';

type TmuxTarget = Extract<PersistentBackendTarget, { backendType: 'tmux' }>;
type HcTarget = Extract<PersistentBackendTarget, { backendType: 'hc' }>;

/** How long a pending hc launch waits for the previous worker to exit
 * before it gives up the switch (see `forkWorkerPrepared`). */
export const COLD_RESUME_WORKER_EXIT_TIMEOUT_MS = 120_000;

/** CLIs whose suspended tmux sessions may resume on hc. Claude Code and the
 * Antigravity terminal TUI resume their native conversation by ID from stores
 * that do not depend on the backend. Antigravity over ACP is excluded: its
 * hidden OSC events do not survive hc (backendCliCompatibilityError). */
export function coldResumeBackendCliEligible(cliId: string | undefined, antigravityTransport?: 'terminal' | 'acp'): boolean {
  if (cliId === 'claude-code') return true;
  return cliId === 'antigravity' && antigravityTransport === 'terminal';
}

/** Both the bot switch and the per-session mark are required. The mark is
 * set by `botmux session switch-backend` and consumed by the next cold resume
 * that reaches the decision, whether it switches or keeps tmux. */
export function acceptsColdResumeBackendChange(input: {
  enabled: boolean;
  resume: boolean;
  workerMayBeLive: boolean;
  reattach: boolean;
  botBackend: string;
  cliId: string;
  /** The session's recorded Antigravity transport (recordedAntigravityTransport). */
  antigravityTransport?: 'terminal' | 'acp';
  session: Session;
}): boolean {
  const { session } = input;
  return input.enabled && input.resume && !input.reattach && !input.workerMayBeLive
    && input.botBackend === 'hc' && coldResumeBackendCliEligible(input.cliId, input.antigravityTransport)
    && session.status === 'active' && session.backendType === 'tmux'
    && session.suspendedColdResume === true && session.coldResumeBackendOptIn === true
    && !session.adoptedFrom && !session.pendingForkSession;
}

/** Normal resume checks the recorded and preferred socket labels, including
 * the legacy root for strict workers. Also retain any explicitly saved root
 * so a change in the worker environment cannot hide the old pane. */
export function coldResumeTmuxTargets(
  source: TmuxTarget,
  options: { env: NodeJS.ProcessEnv; cwd: string; strict: boolean },
): TmuxTarget[] {
  const { env, cwd, strict } = options;
  const recorded = normaliseTmuxSocketName(source.socketName);
  const labels = managedTmuxCandidateSockets(recorded, preferredManagedTmuxSocket(env));
  const root = resolveTmuxSocketRoot(env, cwd);
  const roots = strict && env.TMUX_TMPDIR ? [root, TMUX_DEFAULT_SOCKET_ROOT] : [root];
  const targets: TmuxTarget[] = [];
  for (const socketName of labels) {
    const candidateRoots = socketName === recorded && source.socketRoot !== undefined
      ? [source.socketRoot, ...roots] : roots;
    for (const socketRoot of new Set(candidateRoots)) {
      targets.push({ backendType: 'tmux', sessionName: source.sessionName, socketName, socketRoot });
    }
  }
  return targets;
}

/** Treat both a confirmed pane and a failed probe as a blocker. */
export function probeColdResumeTmuxSources(
  targets: TmuxTarget[],
  probe: (target: TmuxTarget) => SessionProbe = target =>
    target.socketRoot !== undefined && !existsSync(target.socketRoot)
      ? 'unknown' : probePersistentBackendTarget(target),
): SessionProbe {
  let result: SessionProbe = 'missing';
  for (const target of targets) {
    const state = probe(target);
    if (state === 'exists') return state;
    if (state === 'unknown') result = state;
  }
  return result;
}

/** Persist both identities before dispatching init, when the new pane can
 * first become live. Existing runtime readers continue to use backendType. */
export function stampColdResumeBackend(session: Session, source: TmuxTarget, target: HcTarget): void {
  delete session.coldResumeBackendOptIn;
  session.coldResumePreviousTmux = source;
  session.backendType = target.backendType;
  session.persistentBackendTarget = target;
}

/** Exit and daemon recovery share the same fail-closed rollback rule. A live
 * or unanswerable target may still own the transcript, so keep its stamp. */
export function rollbackColdResumeBackend(
  session: Session,
  probe: (target: HcTarget) => SessionProbe = target =>
    hcCoreAbsent(target.socket) ? 'missing' : probePersistentBackendTarget(target),
): boolean {
  const source = session.coldResumePreviousTmux;
  const target = session.persistentBackendTarget;
  if (!source || session.status !== 'active' || session.backendType !== 'hc'
    || target?.backendType !== 'hc' || probe(target) !== 'missing') return false;
  session.backendType = source.backendType;
  session.persistentBackendTarget = source;
  delete session.coldResumePreviousTmux;
  return true;
}
