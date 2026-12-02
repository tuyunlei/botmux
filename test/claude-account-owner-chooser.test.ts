/**
 * Claude Code's account-owner chooser (TEMPORARY, fork-only). Fixtures are
 * live 2.1.334 captures, see test/fixtures/claude-account-owner/README.md.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  mayShowClaudeOwnerChooser,
  parseClaudeOwnerScreen,
  planClaudeOwnerChooserStep,
  type ClaudeOwnerScreen,
} from '../src/utils/claude-account-owner-chooser.js';

const fixture = (name: string) => readFileSync(join(process.cwd(), 'test/fixtures/claude-account-owner', name), 'utf-8');

describe('parseClaudeOwnerScreen on live captures', () => {
  it('reads the chooser as drawn, focus on Exit', () => {
    expect(parseClaudeOwnerScreen(fixture('chooser-exit-focused.ansi'))).toEqual({
      kind: 'chooser',
      startedAs: 'old@example.com',
      loggedInAs: 'new@example.com',
      copyTo: 'new@example.com',
      options: ['exit', 'change_login', 'copy'],
      focused: 'exit',
      guard: false,
    });
    expect(parseClaudeOwnerScreen(fixture('chooser-exit-focused-60cols.ansi'))).toMatchObject({ kind: 'chooser', focused: 'exit' });
  });

  it('follows the focus down the list', () => {
    expect(parseClaudeOwnerScreen(fixture('chooser-change-login-focused.ansi'))).toMatchObject({ kind: 'chooser', focused: 'change_login' });
    expect(parseClaudeOwnerScreen(fixture('chooser-copy-focused.ansi'))).toMatchObject({ kind: 'chooser', focused: 'copy' });
  });

  it('recognises the type-ahead guard footer', () => {
    expect(parseClaudeOwnerScreen(fixture('chooser-typeahead-guard.ansi'))).toMatchObject({ kind: 'chooser', focused: 'exit', guard: true });
  });

  it('reads the copy confirmation', () => {
    expect(parseClaudeOwnerScreen(fixture('confirm-go-back-focused.ansi'))).toEqual({ kind: 'confirm', copyTo: 'new@example.com', focused: 'go_back' });
    expect(parseClaudeOwnerScreen(fixture('confirm-continue-focused.ansi'))).toEqual({ kind: 'confirm', copyTo: 'new@example.com', focused: 'continue' });
  });

  it('reads the copied line once the composer is back', () => {
    expect(parseClaudeOwnerScreen(fixture('copied.ansi'))).toEqual({ kind: 'copied', copiedTo: 'new@example.com' });
  });

  it('works on plain text too (no SGR codes)', () => {
    const plain = fixture('chooser-copy-focused.ansi').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    expect(parseClaudeOwnerScreen(plain)).toMatchObject({ kind: 'chooser', focused: 'copy' });
  });
});

describe('parseClaudeOwnerScreen refuses what it does not know', () => {
  const chooser = fixture('chooser-exit-focused.ansi');

  it('ignores ordinary screens and the running-session block line', () => {
    expect(parseClaudeOwnerScreen('')).toBeNull();
    const blocked = [
      '⏺ This session belongs to another account, so nothing was sent. Send a message to choose which account to use.',
      '',
      '─'.repeat(80),
      '❯ ',
      '─'.repeat(80),
    ].join('\n');
    expect(parseClaudeOwnerScreen(blocked)).toBeNull();
  });

  it('treats a dialog quoted above a composer as history', () => {
    const quoted = `${chooser.trimEnd()}\n\n${'─'.repeat(80)}\n❯ \n${'─'.repeat(80)}\n`;
    expect(parseClaudeOwnerScreen(quoted)).toBeNull();
  });

  it('flags a chooser without a Copy row', () => {
    const noCopy = chooser.replace(/[^\n]*Copy to [^\n]*and continue[^\n]*\n/, '');
    expect(parseClaudeOwnerScreen(noCopy)).toEqual({ kind: 'unrecognised', reason: 'chooser has no Copy row' });
  });

  it('flags a Copy row naming another account than the login', () => {
    const other = chooser.replace('Copy to new@example.com', 'Copy to else@example.com');
    expect(parseClaudeOwnerScreen(other)).toMatchObject({ kind: 'unrecognised' });
  });

  it('flags an option it has never seen', () => {
    const extra = chooser.replace(/(\n[^\n]*Change login[^\n]*\n)/, '$1  ❯ Delete everything\n');
    expect(parseClaudeOwnerScreen(extra)).toMatchObject({ kind: 'unrecognised' });
  });

  it('accepts a chooser without Change login', () => {
    const noChange = chooser.replace(/[^\n]*Change login[^\n]*\n/, '');
    expect(parseClaudeOwnerScreen(noChange)).toMatchObject({ kind: 'chooser', options: ['exit', 'copy'], focused: 'exit' });
  });
});

describe('mayShowClaudeOwnerChooser', () => {
  it('matches the dialog in a chunk whose spaces are cursor moves', () => {
    expect(mayShowClaudeOwnerChooser('\x1b[3;3HThis\x1b[1Csession\x1b[1Cbelongs\x1b[1Cto\x1b[1Canother\x1b[1Caccount')).toBe(true);
    expect(mayShowClaudeOwnerChooser(fixture('confirm-go-back-focused.ansi'))).toBe(true);
  });

  it('skips ordinary output', () => {
    expect(mayShowClaudeOwnerChooser('Running another test suite…')).toBe(false);
    expect(mayShowClaudeOwnerChooser('')).toBe(false);
  });
});

describe('planClaudeOwnerChooserStep', () => {
  const read = (name: string) => parseClaudeOwnerScreen(fixture(name)) as ClaudeOwnerScreen;

  it('moves down toward Copy and never presses Enter on Exit or Change login', () => {
    expect(planClaudeOwnerChooserStep(read('chooser-exit-focused.ansi'), {})).toMatchObject({ kind: 'press', key: 'down' });
    const change = read('chooser-change-login-focused.ansi');
    expect(planClaudeOwnerChooserStep(change, { previous: change })).toMatchObject({ kind: 'press', key: 'down' });
  });

  it('presses Enter on Copy only when two reads agree', () => {
    const copy = read('chooser-copy-focused.ansi');
    expect(planClaudeOwnerChooserStep(copy, { previous: null })).toMatchObject({ kind: 'wait' });
    expect(planClaudeOwnerChooserStep(copy, { previous: read('chooser-change-login-focused.ansi') })).toMatchObject({ kind: 'wait' });
    expect(planClaudeOwnerChooserStep(copy, { previous: copy })).toMatchObject({ kind: 'press', key: 'enter' });
  });

  it('re-arms the guarded chooser with ↓ and never Enter', () => {
    const guarded = read('chooser-typeahead-guard.ansi');
    expect(planClaudeOwnerChooserStep(guarded, { previous: guarded })).toMatchObject({ kind: 'press', key: 'down' });
  });

  it('moves up to Continue and confirms it on two reads', () => {
    expect(planClaudeOwnerChooserStep(read('confirm-go-back-focused.ansi'), {})).toMatchObject({ kind: 'press', key: 'up' });
    const cont = read('confirm-continue-focused.ansi');
    expect(planClaudeOwnerChooserStep(cont, {})).toMatchObject({ kind: 'wait' });
    expect(planClaudeOwnerChooserStep(cont, { previous: cont })).toMatchObject({ kind: 'press', key: 'enter' });
  });

  it('finishes on the copied line only after its own Continue', () => {
    const copied = read('copied.ansi');
    expect(planClaudeOwnerChooserStep(copied, {})).toMatchObject({ kind: 'fail' });
    expect(planClaudeOwnerChooserStep(copied, { continuePressed: true, account: 'new@example.com' }))
      .toEqual({ kind: 'done', copiedTo: 'new@example.com' });
  });

  it('fails when the dialog changes account mid-run or the chooser returns after Continue', () => {
    expect(planClaudeOwnerChooserStep(read('chooser-exit-focused.ansi'), { account: 'else@example.com' })).toMatchObject({ kind: 'fail' });
    expect(planClaudeOwnerChooserStep(read('chooser-exit-focused.ansi'), { continuePressed: true })).toMatchObject({ kind: 'fail' });
  });
});
