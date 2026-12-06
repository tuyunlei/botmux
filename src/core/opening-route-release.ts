import type { DaemonSession } from './types.js';

/**
 * The route release an opening runs right after its fork: it hands the turns
 * admitted behind that opening (the opening FIFO, `queuedActivationTail`) to
 * the new worker in order. The daemon owns the release and registers it at
 * load; openings started outside the daemon module (trigger sessions) call it
 * through here, so native and trigger openings share one release.
 */
let release: ((ds: DaemonSession) => void) | undefined;

export function setOpeningRouteRelease(fn: (ds: DaemonSession) => void): void {
  release = fn;
}

/** Without a registered release (no daemon loaded) the opening only drops its
 *  reservation, as before. */
export function releaseOpeningRouteAfterFork(ds: DaemonSession): void {
  if (release) release(ds);
  else ds.initialStartPending = false;
}
