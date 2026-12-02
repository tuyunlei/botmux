import { stripAnsiScreenText } from './idle-detector.js';

/**
 * TEMPORARY (fork-only): Claude Code's "This session belongs to another
 * account" chooser. Drop this module and its worker glue once upstream BotMux
 * answers or surfaces the chooser itself (fork-sync series_todo
 * `drop-temporary-claude-account-owner`).
 *
 * After the Claude login on the machine changes (e.g. a quota account switch),
 * every conversation started under the previous account is owned by it. Claude
 * Code 2.1.334 then refuses to send that conversation with the new login:
 *  - a running session ends its turn with "This session belongs to another
 *    account, so nothing was sent. Send a message to choose which account to
 *    use."; the next submitted message is queued and opens the chooser;
 *  - a resumed session (`--resume`) shows the chooser at startup, before the
 *    composer, and discards whatever is typed while it is up.
 *
 * Captured on 2.1.334 (test/fixtures/claude-account-owner):
 *
 *     This session belongs to another account
 *     Started as    old@example.com
 *     Logged in as  new@example.com
 *     ❯ Exit Claude Code                         (focused by default)
 *       Change login                             (absent for some logins)
 *       Copy to new@example.com and continue
 *     Enter to confirm · Esc to exit             ("Not answered yet · ↓ after
 *                                                 a second" after typed keys)
 *
 *     Copy this session to new@example.com?
 *     Continuing this conversation in a new account shares its history, …
 *       Continue
 *     ❯ Go Back                                  (focused by default)
 *     Enter to confirm · Esc to cancel
 *
 *     ⏺ Copied to new@example.com. The original stays with old@example.com.
 *     ───────── composer ─────────
 *
 * The list wraps (↓ on the last row focuses Exit again), keys typed just
 * before a dialog renders are not taken as an answer, and Esc on the first
 * screen exits Claude Code. So the worker never presses a key from a plan: it
 * reads the screen, presses one key that this module chose for THAT screen,
 * and reads again. Enter is only chosen when the focus is on Copy / Continue
 * on two consecutive reads. Anything this module does not recognise is a
 * mismatch, never a guess.
 */

export type ClaudeOwnerChooserOption = 'exit' | 'change_login' | 'copy';
export type ClaudeOwnerConfirmOption = 'continue' | 'go_back';

export type ClaudeOwnerScreen =
  | {
    kind: 'chooser';
    startedAs: string;
    loggedInAs: string;
    /** Account named by the Copy row. */
    copyTo: string;
    options: ClaudeOwnerChooserOption[];
    focused: ClaudeOwnerChooserOption | null;
    /** "Not answered yet": keys typed before the dialog were held back. */
    guard: boolean;
  }
  | {
    kind: 'confirm';
    copyTo: string;
    focused: ClaudeOwnerConfirmOption | null;
  }
  | {
    kind: 'copied';
    copiedTo: string;
  }
  /** One of the screens above, but not in a shape this module can act on. */
  | { kind: 'unrecognised'; reason: string };

const LEAD = String.raw`^[ \t│┃]*`;
const FOCUS = String.raw`(?:([❯›>])[ \t]*)?`;
const CHOOSER_TITLE_RE = new RegExp(LEAD + String.raw`This session belongs to another account[ \t]*$`);
const STARTED_AS_RE = new RegExp(LEAD + String.raw`Started as[ \t]+(\S+)[ \t]*$`);
const LOGGED_IN_AS_RE = new RegExp(LEAD + String.raw`Logged in as[ \t]+(\S+)[ \t]*$`);
const CHOOSER_OPTION_RE = new RegExp(
  LEAD + FOCUS + String.raw`(Exit Claude Code|Change login|Copy to (\S+) and continue)[ \t]*$`,
);
const CHOOSER_FOOTER_RE = new RegExp(LEAD + String.raw`Enter to confirm · Esc to exit[ \t]*$`);
const CHOOSER_GUARD_RE = new RegExp(LEAD + String.raw`Not answered yet\b`);
const CONFIRM_TITLE_RE = new RegExp(LEAD + String.raw`Copy this session to (\S+)\?[ \t]*$`);
const CONFIRM_OPTION_RE = new RegExp(LEAD + FOCUS + String.raw`(Continue|Go Back)[ \t]*$`);
const CONFIRM_FOOTER_RE = new RegExp(LEAD + String.raw`Enter to confirm · Esc to cancel[ \t]*$`);
const COPIED_START_RE = new RegExp(LEAD + String.raw`(?:⏺[ \t]*)?Copied to \S`);
/** The copied line with its wrapping undone (one space between words). */
const COPIED_TEXT_RE = /^(?:⏺ ?)?Copied to (\S+)\. The original stays with \S.*\.$/;
/** A line that offers a choice: a focus marker in front of text. */
const FOCUS_ROW_RE = new RegExp(LEAD + String.raw`[❯›>][ \t]*\S`);
const COMPOSER_RULE_RE = /─{8,}/;
const COMPOSER_PROMPT_RE = /^[ \t]*❯(?:[ \t]|$)/;
/** The dialogs are drawn at the bottom of the screen, instead of the composer. */
const DIALOG_MAX_ROWS = 14;

function screenLines(rawScreen: string): string[] {
  const lines = stripAnsiScreenText(rawScreen ?? '').split(/\r?\n/).map(line => line.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

function lastIndexMatching(lines: string[], re: RegExp, from = 0): number {
  for (let i = lines.length - 1; i >= from; i--) if (re.test(lines[i])) return i;
  return -1;
}

function parseChooser(body: string[]): ClaudeOwnerScreen {
  let startedAs: string | undefined;
  let loggedInAs: string | undefined;
  let copyTo: string | undefined;
  let focused: ClaudeOwnerChooserOption | null = null;
  let focusCount = 0;
  let footer = false;
  let guard = false;
  const options: ClaudeOwnerChooserOption[] = [];
  for (const line of body) {
    let m: RegExpExecArray | null;
    if ((m = STARTED_AS_RE.exec(line))) { startedAs = m[1]; continue; }
    if ((m = LOGGED_IN_AS_RE.exec(line))) { loggedInAs = m[1]; continue; }
    if ((m = CHOOSER_OPTION_RE.exec(line))) {
      const option: ClaudeOwnerChooserOption = m[2] === 'Exit Claude Code'
        ? 'exit'
        : m[2] === 'Change login' ? 'change_login' : 'copy';
      if (options.includes(option)) return { kind: 'unrecognised', reason: `chooser lists ${option} twice` };
      options.push(option);
      if (option === 'copy') copyTo = m[3];
      if (m[1]) { focused = option; focusCount += 1; }
      continue;
    }
    if (CHOOSER_FOOTER_RE.test(line)) { footer = true; continue; }
    if (CHOOSER_GUARD_RE.test(line)) { guard = true; continue; }
    if (FOCUS_ROW_RE.test(line)) return { kind: 'unrecognised', reason: 'chooser offers an option this build does not know' };
  }
  if (!startedAs || !loggedInAs) return { kind: 'unrecognised', reason: 'chooser does not show both accounts' };
  if (!copyTo || !options.includes('exit')) return { kind: 'unrecognised', reason: 'chooser has no Copy row' };
  if (copyTo !== loggedInAs) return { kind: 'unrecognised', reason: 'Copy row names another account than the login' };
  if (!footer && !guard) return { kind: 'unrecognised', reason: 'chooser footer not drawn yet' };
  if (focusCount > 1) return { kind: 'unrecognised', reason: 'chooser shows more than one focused row' };
  return { kind: 'chooser', startedAs, loggedInAs, copyTo, options, focused, guard };
}

function parseConfirm(body: string[], copyTo: string): ClaudeOwnerScreen {
  let focused: ClaudeOwnerConfirmOption | null = null;
  let focusCount = 0;
  let footer = false;
  const options: ClaudeOwnerConfirmOption[] = [];
  for (const line of body) {
    const m = CONFIRM_OPTION_RE.exec(line);
    if (m) {
      const option: ClaudeOwnerConfirmOption = m[2] === 'Continue' ? 'continue' : 'go_back';
      if (options.includes(option)) return { kind: 'unrecognised', reason: `confirmation lists ${option} twice` };
      options.push(option);
      if (m[1]) { focused = option; focusCount += 1; }
      continue;
    }
    if (CONFIRM_FOOTER_RE.test(line)) { footer = true; continue; }
    if (FOCUS_ROW_RE.test(line)) return { kind: 'unrecognised', reason: 'confirmation offers an option this build does not know' };
  }
  if (!options.includes('continue') || !options.includes('go_back')) {
    return { kind: 'unrecognised', reason: 'confirmation lacks Continue or Go Back' };
  }
  if (!footer) return { kind: 'unrecognised', reason: 'confirmation footer not drawn yet' };
  if (focusCount > 1) return { kind: 'unrecognised', reason: 'confirmation shows more than one focused row' };
  return { kind: 'confirm', copyTo, focused };
}

/** The last copied line, which Claude wraps over the next line or two in a
 *  narrow pane (12-04 replay: "Copied to X." / "The original stays with Y.").
 *  Only directly following non-blank rows continue it; a `Copied to` row that
 *  does not complete the sentence is skipped for an earlier one. */
function copiedLine(lines: string[]): { copiedTo: string; end: number } | null {
  for (let at = lines.length - 1; at >= 0; at--) {
    if (!COPIED_START_RE.test(lines[at])) continue;
    let text = '';
    for (let end = at; end < Math.min(lines.length, at + 3) && (end === at || lines[end].trim()); end++) {
      text = `${text} ${lines[end].replace(/^[ \t│┃]*/, '')}`.replace(/\s+/g, ' ').trim();
      const m = COPIED_TEXT_RE.exec(text);
      if (m) return { copiedTo: m[1], end };
    }
  }
  return null;
}

/**
 * Recognise the account-owner chooser, its copy confirmation, or the line
 * Claude prints once the copy is made, on an authoritative screen (ANSI
 * allowed). Returns null for every other screen — including one where the
 * dialog only appears in history above a composer.
 */
export function parseClaudeOwnerScreen(rawScreen: string): ClaudeOwnerScreen | null {
  const lines = screenLines(rawScreen);
  if (!lines.length) return null;
  const tailStart = Math.max(0, lines.length - DIALOG_MAX_ROWS);
  const confirmAt = lastIndexMatching(lines, CONFIRM_TITLE_RE, tailStart);
  const chooserAt = lastIndexMatching(lines, CHOOSER_TITLE_RE, tailStart);
  const dialogAt = Math.max(confirmAt, chooserAt);
  if (dialogAt >= 0) {
    const body = lines.slice(dialogAt + 1);
    // A composer below the title means the dialog is history, not on screen.
    if (!body.some(line => COMPOSER_RULE_RE.test(line))) {
      if (dialogAt === confirmAt) return parseConfirm(body, CONFIRM_TITLE_RE.exec(lines[confirmAt])![1]);
      return parseChooser(body);
    }
  }
  const copied = copiedLine(lines);
  if (copied) {
    const below = lines.slice(copied.end + 1);
    // Only once the dialog is gone and Claude drew its composer again.
    if (below.some(line => COMPOSER_RULE_RE.test(line)) && below.some(line => COMPOSER_PROMPT_RE.test(line))
      && lastIndexMatching(below, CHOOSER_TITLE_RE) < 0 && lastIndexMatching(below, CONFIRM_TITLE_RE) < 0) {
      return { kind: 'copied', copiedTo: copied.copiedTo };
    }
  }
  return null;
}

/** Cheap pre-filter for a PTY chunk or rendered snapshot: may it show the
 *  chooser or its confirmation? Whitespace may be cursor moves in a chunk. */
export function mayShowClaudeOwnerChooser(text: string): boolean {
  if (!text) return false;
  if (!text.includes('another') && !text.includes('Copy') && !text.includes('Copied')) return false;
  const plain = stripAnsiScreenText(text).replace(/\s+/g, '');
  return plain.includes('Thissessionbelongstoanotheraccount')
    || plain.includes('Copythissessionto')
    || plain.includes('Copiedto');
}

export type ClaudeOwnerChooserAction =
  | { kind: 'press'; key: 'down' | 'up' | 'enter'; reason: string }
  | { kind: 'wait'; reason: string }
  | { kind: 'done'; copiedTo: string }
  | { kind: 'fail'; reason: string };

export interface ClaudeOwnerChooserProgress {
  /** Account the run is copying to, fixed by the first chooser it read. */
  account?: string;
  /** Screen parsed on the previous read (Enter needs the same focus twice). */
  previous?: ClaudeOwnerScreen | null;
  /** Whether the confirmation screen has been reached in this run. */
  confirmSeen?: boolean;
  /** Whether Enter was pressed on Continue in this run. */
  continuePressed?: boolean;
}

function sameFocus(a: ClaudeOwnerScreen | null | undefined, b: ClaudeOwnerScreen): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === 'chooser' && b.kind === 'chooser') return a.focused === b.focused && a.copyTo === b.copyTo && !a.guard;
  if (a.kind === 'confirm' && b.kind === 'confirm') return a.focused === b.focused && a.copyTo === b.copyTo;
  return false;
}

/**
 * Choose the single next step for the screen just read. Never Exit, never
 * Change login, never Go Back, never Esc: the only keys are ↓ toward Copy,
 * ↑ toward Continue, and Enter on a focus seen twice in a row.
 */
export function planClaudeOwnerChooserStep(
  screen: ClaudeOwnerScreen | null,
  progress: ClaudeOwnerChooserProgress,
): ClaudeOwnerChooserAction {
  if (!screen) {
    return { kind: 'wait', reason: progress.continuePressed ? 'waiting for the copy to finish' : 'dialog not on screen' };
  }
  if (screen.kind === 'unrecognised') return { kind: 'wait', reason: screen.reason };
  const account = progress.account;
  if (screen.kind === 'copied') {
    if (!progress.continuePressed) return { kind: 'fail', reason: 'copied line without this run pressing Continue' };
    if (account && screen.copiedTo !== account) return { kind: 'fail', reason: 'copied to another account than the one offered' };
    return { kind: 'done', copiedTo: screen.copiedTo };
  }
  if (account && screen.copyTo !== account) return { kind: 'fail', reason: 'the dialog now names another account' };
  if (screen.kind === 'chooser') {
    if (progress.continuePressed) return { kind: 'fail', reason: 'chooser came back after Continue' };
    if (screen.guard) return { kind: 'press', key: 'down', reason: 'chooser held typed keys back; ↓ after a second re-arms it' };
    if (!screen.focused) return { kind: 'wait', reason: 'chooser shows no focused row' };
    if (screen.focused !== 'copy') return { kind: 'press', key: 'down', reason: `focus on ${screen.focused}; moving toward Copy` };
    if (!sameFocus(progress.previous, screen)) return { kind: 'wait', reason: 'Copy focused; confirming on the next read' };
    return { kind: 'press', key: 'enter', reason: 'Copy focused on two reads' };
  }
  // confirm
  if (progress.continuePressed) return { kind: 'wait', reason: 'waiting for the confirmation to close' };
  if (!screen.focused) return { kind: 'wait', reason: 'confirmation shows no focused row' };
  if (screen.focused !== 'continue') return { kind: 'press', key: 'up', reason: 'focus on Go Back; moving to Continue' };
  if (!sameFocus(progress.previous, screen)) return { kind: 'wait', reason: 'Continue focused; confirming on the next read' };
  return { kind: 'press', key: 'enter', reason: 'Continue focused on two reads' };
}
