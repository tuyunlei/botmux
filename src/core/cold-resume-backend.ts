import { hcCoreAbsent } from '../adapters/backend/hc/core.js';
import type { PersistentBackendTarget, SessionProbe } from '../adapters/backend/types.js';
import type { Session } from '../types.js';
import { probePersistentBackendTarget } from './persistent-backend.js';

type TmuxTarget = Extract<PersistentBackendTarget, { backendType: 'tmux' }>;
type HcTarget = Extract<PersistentBackendTarget, { backendType: 'hc' }>;

export function acceptsColdResumeBackendChange(input: {
  enabled: boolean;
  resume: boolean;
  workerMayBeLive: boolean;
  reattach: boolean;
  botBackend: string;
  cliId: string;
  session: Session;
}): boolean {
  const { session } = input;
  return input.enabled && input.resume && !input.reattach && !input.workerMayBeLive
    && input.botBackend === 'hc' && input.cliId === 'claude-code'
    && session.status === 'active' && session.backendType === 'tmux'
    && session.suspendedColdResume === true
    && !session.adoptedFrom && !session.pendingForkSession;
}

/** Persist both identities before dispatching init, when the new pane can
 * first become live. Existing runtime readers continue to use backendType. */
export function stampColdResumeBackend(session: Session, source: TmuxTarget, target: HcTarget): void {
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
