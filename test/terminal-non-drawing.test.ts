import { describe, expect, it } from 'vitest';
import { isNonDrawingControlOnly } from '../src/core/terminal-non-drawing.js';

describe('non-drawing terminal control chunks', () => {
  for (const start of ['\x1b]', '\x9d']) {
    for (const end of ['\x07', '\x1b\\', '\x9c']) {
      for (const code of [10, 11, 12]) {
        it(`recognizes OSC ${code} color query with ${JSON.stringify([start, end])}`, () => {
          expect(isNonDrawingControlOnly(`${start}${code};?${end}`)).toBe(true);
        });
      }
    }
  }

  it.each([
    // Idle Antigravity every 2 s after a status-line refresh (agy 1.5.20).
    ['agy bracketed paste + modifyOtherKeys', '\x1b[?2004h\x1b[>4;2m'],
    ['repeated agy re-assertions', '\x1b[?2004h\x1b[>4;2m'.repeat(5)],
    ['coalesced color queries', '\x1b]10;?\x07\x1b]11;?\x1b\\\x9d12;?\x9c'],
    ['OSC 7501 status frame', '\x1b]7501;state=idle:app=antigravity\x07'],
    ['OSC 7501 probe', '\x1b]7501;?\x1b\\'],
    ['cursor hide/show', '\x1b[?25l\x1b[?25h'],
    ['mouse and focus reporting', '\x1b[?1000;1006h\x1b[?1004l'],
    ['synchronized output pair', '\x1b[?2026h\x1b[?2026l'],
    ['8-bit CSI mode set', '\x9b?2004h'],
    ['modifyOtherKeys reset', '\x1b[>4m\x1b[>4n'],
    ['kitty keyboard push/pop/query', '\x1b[>1u\x1b[<u\x1b[?u\x1b[=1;1u'],
    ['DA / DSR / XTVERSION', '\x1b[c\x1b[>c\x1b[0c\x1b[6n\x1b[?6n\x1b[5n\x1b[>q'],
    ['DECRQM', '\x1b[?2004$p\x1b[4$p'],
  ])('treats %s as non-drawing', (_label, data) => {
    expect(isNonDrawingControlOnly(data)).toBe(true);
  });

  for (const data of [
    '', ' ', '\r', '\n', 'x', '\x1b[2J', '\x1b[1;1H', '\x1b[m', '\x1b[31m',
    '\x1b]11;rgb:ffff/ffff/ffff\x07', '\x1b]0;title\x07', '\x1b]52;c;?\x07', '\x1b]13;?\x07',
    '\x1b]11;?\x07draft', 'draft\x1b]11;?\x07', '\x1b]11;?\x07\x1b[2J',
    '\x1b]11;?', '\x1b]11;?\x1b', '11;?\x07', '\x1b]11;?extra\x07',
    '\x1b]11;?\x07\n', '\x1b]11;?\x07\x1b',
    // Modes that repaint or switch buffers keep their activity semantics.
    '\x1b[?1049h', '\x1b[?1049l', '\x1b[?47h', '\x1b[?3h', '\x1b[?5h',
    '\x1b[?2004;1049h', '\x1b[?2004h\x1b[?1049h',
    // Fractured sequences.
    '\x1b[?2004', '\x1b[?2004h\x1b[', '\x1b[>4;2', '\x1b]7501;state=idle',
    '\x1b[?2004hok',
  ]) {
    it(`keeps possible screen activity ${JSON.stringify(data)}`, () => {
      expect(isNonDrawingControlOnly(data)).toBe(false);
    });
  }
});
