/**
 * Whether a PTY chunk consists only of complete control sequences that change
 * no terminal cell. Such chunks still reach the renderer and every viewer
 * unchanged; they are just not evidence that the program is doing anything.
 *
 * Why: CLIs re-send input-mode and query sequences while idle. TRAE polls
 * OSC 11 about once a second with a Web viewer attached; idle Antigravity
 * re-enables bracketed paste and modifyOtherKeys (`CSI ? 2004 h CSI > 4 ; 2 m`,
 * 15 bytes) every 2 s after its status-line refresh. Counted as activity, those
 * bytes keep the tmux lifecycle probe on its 1 s cadence, re-capture the screen
 * every 2 s and restart quiet windows forever.
 *
 * Deliberately an allowlist, not an ANSI stripper: cursor moves, erases, SGR,
 * alternate-screen switches, titles, unknown OSC, mixed text and incomplete or
 * fractured sequences all keep their activity semantics.
 *
 * Recognised, each complete, in any combination:
 * - OSC 10/11/12 color queries (`OSC 1x ; ? ST`);
 * - OSC 7501 program-status frames and probes (decoded elsewhere; here they
 *   only count as non-drawing bytes);
 * - DEC private mode set/reset for input, reporting and cursor-visibility
 *   modes (see INPUT_MODES), never for modes that repaint or switch buffers;
 * - xterm modifyOtherKeys / key-modifier options (`CSI > Pp ; Pv m`,
 *   `CSI > Pp n`) and kitty keyboard protocol push/pop/set/query (`CSI > u`,
 *   `CSI < u`, `CSI = u`, `CSI ? u`);
 * - device attribute, status and version queries (`CSI c`, `CSI > c`,
 *   `CSI = c`, `CSI 5 n`, `CSI 6 n`, `CSI ? 6 n`, `CSI > q`) and DECRQM
 *   (`CSI ? Ps $ p`, `CSI Ps $ p`).
 */

/** DEC private modes whose set/reset never changes a cell: application keypad
 * and cursor keys, cursor blink and visibility, mouse and focus reporting,
 * bracketed paste and synchronized output. 3 (column mode), 5 (reverse video),
 * 47/1047/1048/1049 (alternate screen) and the rest are excluded. */
const INPUT_MODES = new Set([1, 12, 25, 66, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016, 2004, 2026]);

const ST = '(?:\\x07|\\x1b\\\\|\\x9c)';
const OSC = '(?:\\x1b\\]|\\x9d)';
const CSI = '(?:\\x1b\\[|\\x9b)';

const SEQUENCE = new RegExp([
  `${OSC}(?:1[012];\\?|7501;[^\\x07\\x1b\\x9c]*)${ST}`,
  `${CSI}\\?(\\d+(?:;\\d+)*)[hl]`,
  `${CSI}>\\d*(?:;\\d*)?[mn]`,
  `${CSI}(?:[>=<]\\d*(?:;\\d+)?|\\?)u`,
  `${CSI}(?:[>=]?0?c|\\??[56]n|>0?q|\\??\\d+\\$p)`,
].join('|'), 'y');

export function isNonDrawingControlOnly(data: string): boolean {
  if (data.length === 0) return false;
  SEQUENCE.lastIndex = 0;
  while (SEQUENCE.lastIndex < data.length) {
    const match = SEQUENCE.exec(data);
    if (!match) return false;
    const modes = match[1];
    if (modes !== undefined && !modes.split(';').every(mode => INPUT_MODES.has(Number(mode)))) return false;
  }
  return true;
}
