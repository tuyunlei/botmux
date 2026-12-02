# Claude Code account-owner chooser — live screens

`tmux capture-pane -e -p` captures of a real Claude Code **2.1.334** pane
(private tmux socket, 200×50 unless named otherwise, real login). The
conversation was a one-line `claude -p` session whose `session-owner` records
were rewritten to the machine's previous account, then resumed with
`claude --resume <id>`; Claude drew the chooser at startup. Accounts are
anonymised to `old@example.com` (started as) and `new@example.com` (logged in
as), the working directory to `/work/repo`.

| file | screen |
|---|---|
| `chooser-exit-focused.ansi` | chooser as drawn: focus on Exit Claude Code |
| `chooser-exit-focused-60cols.ansi` | the same at 60 columns |
| `chooser-change-login-focused.ansi` | after ↓ |
| `chooser-copy-focused.ansi` | after ↓↓ |
| `chooser-typeahead-guard.ansi` | text typed while the chooser is up: footer `Not answered yet · ↓ after a second`; Enter is ignored, the first ↓ after a second only clears it |
| `confirm-go-back-focused.ansi` | Enter on Copy: confirmation, focus on Go Back |
| `confirm-continue-focused.ansi` | after ↑ |
| `copied.ansi` | Enter on Continue: `Copied to … The original stays with …` above the composer (a narrow pane wraps it over two lines; the tests derive that shape from this capture) |

Observed with these screens: the list wraps (↓ on Copy focuses Exit again),
its footer offers Esc to exit Claude Code (never pressed here), text typed while it is up is discarded,
and the copy gets a new session id (`~/.claude/sessions/<pid>.json` names it).
