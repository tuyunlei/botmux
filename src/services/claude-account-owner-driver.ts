/**
 * TEMPORARY (fork-only): answers Claude Code's account-owner chooser for a
 * BotMux-driven session by copying the conversation to the current login.
 * Drop with src/utils/claude-account-owner-chooser.ts once upstream handles
 * the chooser (fork-sync series_todo `drop-temporary-claude-account-owner`).
 *
 * One run = read the screen, press at most one key chosen for that screen,
 * read again (see planClaudeOwnerChooserStep). After Claude prints "Copied
 * to …" the run waits until the worker has followed Claude onto the copy's new
 * session id, and, when a turn's input was written just before the chooser
 * opened (Claude queues it), until that input shows up in the copied session.
 * The input is never typed a second time: a draft left in the composer gets
 * one submit key; anything else is a failure the worker reports.
 */
import {
  parseClaudeOwnerScreen,
  planClaudeOwnerChooserStep,
  type ClaudeOwnerChooserProgress,
  type ClaudeOwnerScreen,
} from '../utils/claude-account-owner-chooser.js';

/** What a key can change on screen: which dialog, which row, the guard. */
function screenSignature(screen: ClaudeOwnerScreen | null): string {
  if (!screen) return 'none';
  if (screen.kind === 'chooser') return `chooser:${screen.focused}:${screen.guard}`;
  if (screen.kind === 'confirm') return `confirm:${screen.focused}`;
  if (screen.kind === 'copied') return 'copied';
  return `unrecognised:${screen.reason}`;
}

export interface ClaudeOwnerChooserWrittenInput {
  content: string;
  writtenAtMs: number;
}

export type ClaudeOwnerChooserOutcome =
  | {
    status: 'copied';
    copiedTo: string;
    cliSessionId: string;
    /** What happened to the input written before the chooser opened. */
    input: 'none' | 'ran_from_queue' | 'submitted_from_composer';
  }
  | {
    status: 'failed'; reason: string; copied: boolean;
    /** The dialog timed out, but Claude reported a fork during the run and the
     *  CLI's session id has moved: very likely copied after all, so the worker
     *  posts no notice (12-05). Everything else is as for any failure. */
    quiet?: true;
  }
  | { status: 'aborted'; reason: string };

export interface ClaudeOwnerChooserDriverDeps {
  /** Authoritative viewport (ANSI allowed). Throws or returns '' when unreadable. */
  captureScreen(): string;
  pressKey(key: 'down' | 'up' | 'enter'): boolean;
  /** Press the composer's submit key once (a parked draft). */
  pressSubmit(): boolean;
  /** Re-read Claude's pid-state record and publish a moved session id. */
  refreshCliSessionId(): void;
  currentCliSessionId(): string | undefined;
  /** Read-only: the session id Claude's pid-state record names now. Follows,
   *  rebinds, ingests and publishes nothing (the timeout-notice check only). */
  peekCliSessionId(): string | undefined;
  /** Whether the transcript Claude now writes holds `content` from a record at or after `sinceMs`. */
  transcriptHasInput(content: string, sinceMs: number): boolean;
  composerHoldsInput(screen: string, content: string): boolean;
  /** The CLI generation the run started on is still the live one. */
  isCurrent(): boolean;
  log(line: string): void;
  now(): number;
  schedule(ms: number, fn: () => void): () => void;
}

export interface ClaudeOwnerChooserDriverOptions {
  stepMs: number;
  /** Minimum gap between two keys, and before the first one: Claude holds back
   *  keys that arrive within about a second of the dialog (re)drawing
   *  ("Not answered yet · ↓ after a second"). */
  keyGapMs: number;
  /** Gap before the key that re-arms a chooser holding typed keys back. */
  guardKeyGapMs: number;
  /** How long a key gets to show on screen before the next one is chosen. */
  keyEffectMs: number;
  maxKeys: number;
  dialogTimeoutMs: number;
  /** Consecutive reads of a dialog this build cannot act on before giving up. */
  unrecognisedLimit: number;
  sessionIdTimeoutMs: number;
  deliveryTimeoutMs: number;
  /** How long Claude gets to start a queued input before a parked draft is submitted. */
  composerSubmitAfterMs: number;
}

export const CLAUDE_OWNER_CHOOSER_DEFAULTS: ClaudeOwnerChooserDriverOptions = {
  stepMs: 400,
  keyGapMs: 1_100,
  guardKeyGapMs: 1_200,
  keyEffectMs: 1_500,
  maxKeys: 12,
  dialogTimeoutMs: 45_000,
  unrecognisedLimit: 8,
  sessionIdTimeoutMs: 15_000,
  deliveryTimeoutMs: 20_000,
  composerSubmitAfterMs: 4_000,
};

type Phase = 'dialog' | 'session' | 'delivery';

export class ClaudeOwnerChooserDriver {
  private readonly opts: ClaudeOwnerChooserDriverOptions;
  private running = false;
  private phase: Phase = 'dialog';
  private cancelTimer: (() => void) | null = null;
  private startedAtMs = 0;
  private phaseStartedAtMs = 0;
  private lastKeyAtMs = -Infinity;
  /** Screen signature read right before the last key, until the key shows. */
  private beforeKey: string | null = null;
  private keys = 0;
  private unrecognised = 0;
  private progress: ClaudeOwnerChooserProgress = {};
  private copiedTo = '';
  /** Claude's SessionStart hook reported source=fork during this run. */
  private forkSeen = false;
  private cliSessionId = '';
  private preCliSessionId: string | undefined;
  private writtenInput: ClaudeOwnerChooserWrittenInput | undefined;
  private composerSubmitted = false;
  private onDone: ((outcome: ClaudeOwnerChooserOutcome) => void) | null = null;

  constructor(
    private readonly deps: ClaudeOwnerChooserDriverDeps,
    opts: Partial<ClaudeOwnerChooserDriverOptions> = {},
  ) {
    this.opts = { ...CLAUDE_OWNER_CHOOSER_DEFAULTS, ...opts };
  }

  isRunning(): boolean {
    return this.running;
  }

  start(
    input: { preCliSessionId?: string; writtenInput?: ClaudeOwnerChooserWrittenInput },
    onDone: (outcome: ClaudeOwnerChooserOutcome) => void,
  ): void {
    if (this.running) return;
    this.running = true;
    this.phase = 'dialog';
    this.startedAtMs = this.phaseStartedAtMs = this.deps.now();
    // The chooser may have just been drawn: the first key waits a gap too.
    this.lastKeyAtMs = this.startedAtMs;
    this.beforeKey = null;
    this.keys = 0;
    this.unrecognised = 0;
    this.progress = {};
    this.copiedTo = '';
    this.forkSeen = false;
    this.cliSessionId = '';
    this.preCliSessionId = input.preCliSessionId;
    this.writtenInput = input.writtenInput;
    this.composerSubmitted = false;
    this.onDone = onDone;
    this.deps.log(`Claude account-owner chooser: answering it (Copy → Continue)${
      input.writtenInput ? '; a turn input written just before it is queued in Claude' : ''}`);
    this.tick();
  }

  /** SessionStart source=fork arrived (the worker forwards it only for a run on the current CLI). */
  noteForkSessionStart(): void {
    if (!this.running) return;
    this.forkSeen = true;
    this.deps.log('Claude account-owner chooser: Claude reported SessionStart source=fork');
  }

  abort(reason: string): void {
    if (!this.running) return;
    this.finish({ status: 'aborted', reason });
  }

  private finish(outcome: ClaudeOwnerChooserOutcome): void {
    this.running = false;
    this.cancelTimer?.();
    this.cancelTimer = null;
    const done = this.onDone;
    this.onDone = null;
    done?.(outcome);
  }

  private fail(reason: string, quiet = false): void {
    this.deps.log(`Claude account-owner chooser: stopped — ${reason}${quiet ? ' (no notice: see above)' : ''}`);
    this.finish({ status: 'failed', reason, copied: this.phase !== 'dialog', ...(quiet ? { quiet: true as const } : {}) });
  }

  private next(ms = this.opts.stepMs): void {
    this.cancelTimer = this.deps.schedule(ms, () => {
      this.cancelTimer = null;
      this.tick();
    });
  }

  private enterPhase(phase: Phase): void {
    this.phase = phase;
    this.phaseStartedAtMs = this.deps.now();
  }

  private tick(): void {
    if (!this.running) return;
    if (!this.deps.isCurrent()) {
      this.finish({ status: 'aborted', reason: 'the CLI generation changed' });
      return;
    }
    try {
      if (this.phase === 'dialog') this.dialogTick();
      else if (this.phase === 'session') this.sessionTick();
      else this.deliveryTick();
    } catch (err) {
      this.fail(`unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private dialogTick(): void {
    const now = this.deps.now();
    if (now - this.phaseStartedAtMs > this.opts.dialogTimeoutMs) {
      this.fail('the dialog did not finish in time', this.copiedPerForkAndSessionId());
      return;
    }
    let raw = '';
    try { raw = this.deps.captureScreen(); } catch { raw = ''; }
    if (!raw.trim()) { this.next(); return; }
    const screen = parseClaudeOwnerScreen(raw);
    if (screen?.kind === 'unrecognised') {
      this.unrecognised += 1;
      if (this.unrecognised >= this.opts.unrecognisedLimit) {
        this.fail(`the dialog is not in a shape BotMux knows (${screen.reason})`);
        return;
      }
    } else {
      this.unrecognised = 0;
    }
    if (!screen && !this.progress.account) {
      // The run starts only from a chooser on screen; if it is gone before the
      // first key, someone else answered it.
      this.finish({ status: 'aborted', reason: 'the chooser is no longer on screen' });
      return;
    }
    if (screen && (screen.kind === 'chooser' || screen.kind === 'confirm') && !this.progress.account) {
      this.progress.account = screen.copyTo;
    }
    if (screen?.kind === 'confirm') this.progress.confirmSeen = true;
    // Choose the next key only once the last one shows (or had its time): a
    // TUI that repaints late would otherwise take two ↓ and wrap past Copy.
    if (this.beforeKey !== null) {
      if (screenSignature(screen) === this.beforeKey && now - this.lastKeyAtMs < this.opts.keyEffectMs) {
        this.next();
        return;
      }
      this.beforeKey = null;
    }
    const action = planClaudeOwnerChooserStep(screen, this.progress);
    if (action.kind === 'fail') { this.fail(action.reason); return; }
    if (action.kind === 'done') {
      this.copiedTo = action.copiedTo;
      this.deps.log(`Claude account-owner chooser: Claude copied the session to the current login`);
      this.enterPhase('session');
      this.next(0);
      return;
    }
    if (action.kind === 'wait') {
      this.progress.previous = screen;
      this.next();
      return;
    }
    const gap = screen?.kind === 'chooser' && screen.guard ? this.opts.guardKeyGapMs : this.opts.keyGapMs;
    if (now - this.lastKeyAtMs < gap) {
      this.next(Math.max(50, gap - (now - this.lastKeyAtMs)));
      return;
    }
    if (this.keys >= this.opts.maxKeys) {
      this.fail('too many keys without reaching Continue');
      return;
    }
    if (!this.deps.pressKey(action.key)) {
      this.fail(`the backend refused the ${action.key} key`);
      return;
    }
    this.keys += 1;
    this.lastKeyAtMs = now;
    this.beforeKey = screenSignature(screen);
    this.deps.log(`Claude account-owner chooser: pressed ${action.key} (${action.reason})`);
    if (action.key === 'enter' && screen?.kind === 'confirm') this.progress.continuePressed = true;
    // Every key needs fresh reads before the next Enter.
    this.progress.previous = null;
    this.next();
  }

  /** Fresh check at the dialog timeout: a fork during this run and a moved CLI session id. */
  private copiedPerForkAndSessionId(): boolean {
    if (!this.forkSeen) return false;
    const id = this.deps.peekCliSessionId();
    if (!id || id === this.preCliSessionId) return false;
    this.deps.log(`Claude account-owner chooser: the copied screen was not recognised, but Claude reported a fork and the CLI moved to session ${id}`);
    return true;
  }

  private sessionTick(): void {
    this.deps.refreshCliSessionId();
    const id = this.deps.currentCliSessionId();
    if (id && id !== this.preCliSessionId) {
      this.cliSessionId = id;
      this.deps.log(`Claude account-owner chooser: following the copy as CLI session ${id}`);
      if (!this.writtenInput) {
        this.finish({ status: 'copied', copiedTo: this.copiedTo, cliSessionId: id, input: 'none' });
        return;
      }
      this.enterPhase('delivery');
      this.next(0);
      return;
    }
    if (this.deps.now() - this.phaseStartedAtMs > this.opts.sessionIdTimeoutMs) {
      this.fail('Claude copied the session, but no new CLI session id was published');
      return;
    }
    this.next();
  }

  private deliveryTick(): void {
    const input = this.writtenInput!;
    if (this.deps.transcriptHasInput(input.content, this.startedAtMs)) {
      this.finish({
        status: 'copied', copiedTo: this.copiedTo, cliSessionId: this.cliSessionId,
        input: this.composerSubmitted ? 'submitted_from_composer' : 'ran_from_queue',
      });
      return;
    }
    const elapsed = this.deps.now() - this.phaseStartedAtMs;
    if (!this.composerSubmitted && elapsed >= this.opts.composerSubmitAfterMs) {
      let raw = '';
      try { raw = this.deps.captureScreen(); } catch { raw = ''; }
      if (raw && this.deps.composerHoldsInput(raw, input.content)) {
        this.composerSubmitted = true;
        if (!this.deps.pressSubmit()) {
          this.fail('the turn input is parked in the composer and the submit key was refused');
          return;
        }
        this.deps.log('Claude account-owner chooser: the turn input was parked in the composer; submitted it once');
      }
    }
    if (elapsed > this.opts.deliveryTimeoutMs) {
      this.fail('the turn input written before the chooser did not reach the copied session');
      return;
    }
    this.next();
  }
}
