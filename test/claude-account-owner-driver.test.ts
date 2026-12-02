/**
 * The account-owner chooser driver (TEMPORARY, fork-only) against a simulated
 * Claude Code 2.1.334 dialog that renders the live captures in
 * test/fixtures/claude-account-owner and behaves as observed: the list wraps,
 * a type-ahead guard swallows Enter and the first ↓, Esc never needed.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClaudeOwnerChooserDriver,
  type ClaudeOwnerChooserDriverDeps,
  type ClaudeOwnerChooserOutcome,
} from '../src/services/claude-account-owner-driver.js';

const fixture = (name: string) => readFileSync(join(process.cwd(), 'test/fixtures/claude-account-owner', name), 'utf-8');

type Key = 'down' | 'up' | 'enter';

class FakeClaude {
  screen: 'chooser' | 'confirm' | 'copied' | 'exited' | 'login' = 'chooser';
  focus = 0; // chooser: 0 exit, 1 change login, 2 copy; confirm: 0 continue, 1 go back
  guard = false;
  /** Keys show up one read late, the way a busy TUI repaints. */
  lagReads = 0;
  private lagged: Key[] = [];
  keys: Key[] = [];
  /** What Claude draws once the copy is made (default: the live single-line capture). */
  copiedScreen = fixture('copied.ansi');
  /** Claude's SessionStart hook with source=fork, fired by the copy. */
  onCopied: () => void = () => {};

  render(): string {
    const out = this.draw();
    // A lagged key shows up only on the read after the one that follows it.
    this.drainLag();
    return out;
  }

  private draw(): string {
    if (this.screen === 'chooser') {
      if (this.guard) return fixture('chooser-typeahead-guard.ansi');
      return fixture(['chooser-exit-focused.ansi', 'chooser-change-login-focused.ansi', 'chooser-copy-focused.ansi'][this.focus]);
    }
    if (this.screen === 'confirm') return fixture(this.focus === 0 ? 'confirm-continue-focused.ansi' : 'confirm-go-back-focused.ansi');
    if (this.screen === 'copied') return this.copiedScreen;
    return `$ ${this.screen}\n`;
  }

  press(key: Key): boolean {
    this.keys.push(key);
    if (this.lagReads > 0) this.lagged.push(key);
    else this.apply(key);
    return true;
  }

  private drainLag(): void {
    const keys = this.lagged;
    this.lagged = [];
    for (const key of keys) this.apply(key);
  }

  private apply(key: Key): void {
    if (this.screen === 'chooser') {
      if (this.guard) { if (key === 'down') this.guard = false; return; }
      if (key === 'down') this.focus = (this.focus + 1) % 3;
      if (key === 'up') this.focus = (this.focus + 2) % 3;
      if (key === 'enter') {
        if (this.focus === 0) this.screen = 'exited';
        else if (this.focus === 1) this.screen = 'login';
        else { this.screen = 'confirm'; this.focus = 1; }
      }
    } else if (this.screen === 'confirm') {
      if (key === 'down' || key === 'up') this.focus = 1 - this.focus;
      if (key === 'enter') {
        if (this.focus === 0) { this.screen = 'copied'; this.onCopied(); }
        else { this.screen = 'chooser'; this.focus = 2; }
      }
    }
  }
}

interface Harness {
  claude: FakeClaude;
  deps: ClaudeOwnerChooserDriverDeps;
  logs: string[];
  run(driver: ClaudeOwnerChooserDriver, input?: Parameters<ClaudeOwnerChooserDriver['start']>[0]): ClaudeOwnerChooserOutcome;
  state: { sessionId?: string; inputInTranscript: boolean; composerHolds: boolean; submits: number; current: boolean };
}

function harness(claude = new FakeClaude()): Harness {
  let now = 1_000_000;
  const queue: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const logs: string[] = [];
  const state: Harness['state'] = { sessionId: 'old-session', inputInTranscript: false, composerHolds: false, submits: 0, current: true };
  const deps: ClaudeOwnerChooserDriverDeps = {
    captureScreen: () => claude.render(),
    pressKey: key => claude.press(key),
    pressSubmit: () => { state.submits += 1; state.composerHolds = false; state.inputInTranscript = true; return true; },
    refreshCliSessionId: () => { if (claude.screen === 'copied') state.sessionId = 'new-session'; },
    currentCliSessionId: () => state.sessionId,
    // Claude's pid-state record: moves with the copy, whether or not anyone follows it.
    peekCliSessionId: () => (claude.screen === 'copied' ? 'new-session' : 'old-session'),
    transcriptHasInput: () => state.inputInTranscript,
    composerHoldsInput: () => state.composerHolds,
    isCurrent: () => state.current,
    log: line => { logs.push(line); },
    now: () => now,
    schedule: (ms, fn) => {
      const entry = { at: now + ms, fn, cancelled: false };
      queue.push(entry);
      return () => { entry.cancelled = true; };
    },
  };
  return {
    claude, deps, logs, state,
    run(driver, input = { preCliSessionId: 'old-session' }) {
      let outcome: ClaudeOwnerChooserOutcome | undefined;
      driver.start(input, o => { outcome = o; });
      for (let i = 0; i < 2_000 && !outcome; i++) {
        queue.sort((a, b) => a.at - b.at);
        const next = queue.shift();
        if (!next) break;
        if (next.cancelled) continue;
        now = Math.max(now, next.at);
        next.fn();
      }
      if (!outcome) throw new Error(`driver never finished; logs:\n${logs.join('\n')}`);
      return outcome;
    },
  };
}

const COMPOSER_ONLY = `${'─'.repeat(80)}\n❯ \n${'─'.repeat(80)}\n`;

describe('ClaudeOwnerChooserDriver', () => {
  it('copies the session from the chooser as drawn: ↓ ↓ Enter, ↑ Enter', () => {
    const h = harness();
    const outcome = h.run(new ClaudeOwnerChooserDriver(h.deps));
    expect(outcome).toEqual({ status: 'copied', copiedTo: 'new@example.com', cliSessionId: 'new-session', input: 'none' });
    expect(h.claude.keys).toEqual(['down', 'down', 'enter', 'up', 'enter']);
  });

  it('gets through the type-ahead guard without ever selecting Exit', () => {
    const claude = new FakeClaude();
    claude.guard = true;
    const h = harness(claude);
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toMatchObject({ status: 'copied' });
    expect(claude.keys).toEqual(['down', 'down', 'down', 'enter', 'up', 'enter']);
  });

  it('never presses Enter on a focus it has not read twice, even when keys land late', () => {
    const claude = new FakeClaude();
    claude.lagReads = 1;
    const h = harness(claude);
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toMatchObject({ status: 'copied' });
    expect(claude.screen).toBe('copied');
  });

  it('starts from a confirmation on Go Back left by a wrapped list', () => {
    const claude = new FakeClaude();
    claude.focus = 2;
    const h = harness(claude);
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toMatchObject({ status: 'copied' });
    expect(claude.keys).toEqual(['enter', 'up', 'enter']);
  });

  it('waits for the queued turn input to reach the copied session', () => {
    const h = harness();
    let reads = 0;
    h.deps.transcriptHasInput = () => (h.claude.screen === 'copied' && ++reads > 3);
    const outcome = h.run(new ClaudeOwnerChooserDriver(h.deps), {
      preCliSessionId: 'old-session', writtenInput: { content: 'hello', writtenAtMs: 999_000 },
    });
    expect(outcome).toMatchObject({ status: 'copied', input: 'ran_from_queue' });
    expect(h.state.submits).toBe(0);
  });

  it('submits a draft parked in the composer once, and never retypes it', () => {
    const h = harness();
    h.state.composerHolds = true;
    const outcome = h.run(new ClaudeOwnerChooserDriver(h.deps), {
      preCliSessionId: 'old-session', writtenInput: { content: 'hello', writtenAtMs: 999_000 },
    });
    expect(outcome).toMatchObject({ status: 'copied', input: 'submitted_from_composer' });
    expect(h.state.submits).toBe(1);
  });

  it('reports a queued input that never arrives instead of sending it again', () => {
    const h = harness();
    const outcome = h.run(new ClaudeOwnerChooserDriver(h.deps), {
      preCliSessionId: 'old-session', writtenInput: { content: 'hello', writtenAtMs: 999_000 },
    });
    expect(outcome).toMatchObject({ status: 'failed', copied: true });
    expect(h.state.submits).toBe(0);
  });

  it('fails when no new CLI session id is published after the copy', () => {
    const h = harness();
    h.deps.refreshCliSessionId = () => {};
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toMatchObject({ status: 'failed', copied: true });
  });

  it('stops without a key on a chooser it cannot act on', () => {
    const claude = new FakeClaude();
    const h = harness(claude);
    h.deps.captureScreen = () => fixture('chooser-exit-focused.ansi').replace(/[^\n]*Copy to [^\n]*\n/, '');
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toMatchObject({ status: 'failed', copied: false });
    expect(claude.keys).toEqual([]);
  });

  it('aborts when the CLI generation changes mid-run', () => {
    const h = harness();
    const realPress = h.deps.pressKey;
    h.deps.pressKey = key => { h.state.current = false; return realPress(key); };
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toMatchObject({ status: 'aborted' });
    expect(h.claude.keys).toEqual(['down']);
  });

  it('caps the number of keys', () => {
    const claude = new FakeClaude();
    const h = harness(claude);
    // A chooser whose focus never moves: ↓ is swallowed every time.
    h.deps.pressKey = key => { claude.keys.push(key); return true; };
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps, { maxKeys: 5 }))).toMatchObject({ status: 'failed', copied: false });
    expect(claude.keys).toEqual(['down', 'down', 'down', 'down', 'down']);
  });

  it('completes on a copied line wrapped over two lines, with no notice', () => {
    const claude = new FakeClaude();
    claude.copiedScreen = fixture('copied.ansi').replace('. The original stays with', '.\n  The original stays with');
    const h = harness(claude);
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toEqual({
      status: 'copied', copiedTo: 'new@example.com', cliSessionId: 'new-session', input: 'none',
    });
  });

  it('does not take two unrelated rows around a blank row as the copy (review probe)', () => {
    const claude = new FakeClaude();
    claude.copiedScreen = fixture('copied.ansi')
      .replace(' The original stays with old@example.com.', '\n\nThe original stays with its owner.');
    const h = harness(claude);
    h.deps.refreshCliSessionId = () => {}; // the id stays where it was
    // Not "copied" (which would end in the 15 s session-id wait): the dialog
    // timeout, as on base.
    expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toEqual({
      status: 'failed', reason: 'the dialog did not finish in time', copied: false,
    });
  });

  describe('dialog timeout notice', () => {
    // The copy happens, but the screen after it is not recognised (12-05).
    const unrecognisedCopy = () => {
      const claude = new FakeClaude();
      claude.copiedScreen = COMPOSER_ONLY;
      return claude;
    };

    it('is skipped when Claude reported a fork during the run and the CLI session id moved', () => {
      const claude = unrecognisedCopy();
      const h = harness(claude);
      // Review probe (round 3): the check must not follow, rebind, ingest or publish.
      let refreshes = 0;
      let currentReads = 0;
      h.deps.refreshCliSessionId = () => { refreshes += 1; };
      h.deps.currentCliSessionId = () => { currentReads += 1; return 'old-session'; };
      const driver = new ClaudeOwnerChooserDriver(h.deps);
      claude.onCopied = () => driver.noteForkSessionStart();
      expect(h.run(driver)).toEqual({ status: 'failed', reason: 'the dialog did not finish in time', copied: false, quiet: true });
      expect(claude.keys).toEqual(['down', 'down', 'enter', 'up', 'enter']);
      expect(refreshes).toBe(0);
      expect(currentReads).toBe(0);
    });

    it('is sent without a fork signal, as before', () => {
      const h = harness(unrecognisedCopy());
      expect(h.run(new ClaudeOwnerChooserDriver(h.deps))).toEqual({ status: 'failed', reason: 'the dialog did not finish in time', copied: false });
    });

    it('is sent with a fork signal but an unchanged CLI session id', () => {
      const claude = unrecognisedCopy();
      const h = harness(claude);
      h.deps.peekCliSessionId = () => 'old-session';
      let refreshes = 0;
      h.deps.refreshCliSessionId = () => { refreshes += 1; };
      const driver = new ClaudeOwnerChooserDriver(h.deps);
      claude.onCopied = () => driver.noteForkSessionStart();
      expect(h.run(driver)).toEqual({ status: 'failed', reason: 'the dialog did not finish in time', copied: false });
      expect(refreshes).toBe(0);
    });

    it('is sent when the fork signal came before the run', () => {
      const h = harness(unrecognisedCopy());
      const driver = new ClaudeOwnerChooserDriver(h.deps);
      driver.noteForkSessionStart();
      expect(h.run(driver)).toEqual({ status: 'failed', reason: 'the dialog did not finish in time', copied: false });
    });
  });
});
