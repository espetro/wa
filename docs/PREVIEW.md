# Browser preview of the TUI

`cd hub && pnpm preview` starts a dev rig, `hub/scripts/tui-web.ts`, that shows the real wa TUI in a browser. It is for looking at layout and chrome and for driving the TUI with `playwright-cli`. It never shows live data.

## How it works

- The TUI view and keymap run inside `createTestApp`, exactly as `hub/test/tui/tui.test.ts` runs them.
- The data comes from the tests' fake hub (`hub/test/tui/fake-hub-ext.ts`) on a throwaway loopback endpoint in a temp dir, seeded by `hub/test/tui/fixture.ts`. All names and messages are invented: groups, direct chats, unread and mention badges, a long name, CJK and emoji names, a long scrollable thread with wrapped lines, media placeholders, pending drafts and a Spanish chat.
- The styled cell grid is serialized with the xterm palette and streamed to a plain HTML page over SSE. Keys, clicks and the wheel are posted back as terminal bytes.
- There is no vite, no bundler and no worker. The rig is one Node script plus `fake-hub-ext.ts` and `fixture.ts`.

## Safety

The rig never reaches the real hub. It does not import the CLI's endpoint or token helpers, it hands the TUI the fake endpoint and token explicitly, and it deletes `WA_HUB_ADDR`, `WA_SOCKET`, `WA_TOKEN`, `WA_HUB*`, `XDG_RUNTIME_DIR` and `XDG_STATE_HOME` from its environment before the TUI is created. A bogus or real `WA_HUB_ADDR` makes no difference. It binds `127.0.0.1` only and has no mutation surface beyond the in-memory fake hub.

## Options

`pnpm preview -- --port 5273 --cols 120 --rows 36 --lang es`

- `--port` or `WA_PREVIEW_PORT`, default 5273
- `--cols` and `--rows` or `WA_PREVIEW_COLS` and `WA_PREVIEW_ROWS`, default 120x36; use them to check the narrow, normal, wide and short layout tiers
- `--lang` or `WA_LANG`, for the chrome language: en, es, de, fr, pt-BR, hi or zh-CN (see `docs/I18N.md`; Devanagari is clipped and loosely spaced in the page because the monospace font has no glyphs for it)
- `--now <ms>` or `WA_PREVIEW_NOW`, to pin every timestamp so a second rig (the grid diff in `docs/TUI-GRID-DIFF.md`) serves identical data
- `--fixture default|hostile|empty` or `WA_PREVIEW_FIXTURE`, to seed the hostile and empty fixture sets from `hub/test/tui/fixture.ts`

## Client health states

The fake hub answers the hub's `health` method for any state of the model, so the status bar and the health dialog (`H`) can be previewed and screenshotted in each one.

- `--health <state>` or `WA_PREVIEW_HEALTH`: start in one of `ready`, `syncing`, `connecting`, `reconnecting`, `logged_out`, `error`, `sidecar_down`, `disconnected`. `--health cycle` steps to the next state every 6 s.
- `GET /health?state=<state>` switches the state live; the TUI picks it up within 0.5 s (the rig polls fast). A bad state answers 400 with the list.
- In tests, `startFakeHubExt({ health: "error" })` and `hub.health = "ready"`; `healthMethod: false` makes the hub answer like one that predates `health`. The CLI fake hub (`test/cli/fake-hub.ts`) takes the same `health` option. The invented payloads live in `test/health-fixtures.ts`: no real account, no real errors.

## Endpoints

- `GET /` the page, `GET /events` the SSE grid stream, `GET /snapshot` the current grid plus plain text lines
- `POST /input {data}` raw terminal bytes, `/press {shortcut}` a named key such as `ctrl+n`, `/click {x,y}`, `/wheel {x,y,dir}`, `/resize {cols,rows}`, `/drop` drops the hub connections so the reconnect path can be previewed

## Driving it with playwright-cli

```
playwright-cli open http://127.0.0.1:5273
playwright-cli press j
playwright-cli press i
playwright-cli screenshot
```

The page forwards `keydown` to the app (arrows, Home, End and the page keys carry their Shift, Alt and Ctrl modifiers as xterm `CSI 1;m` sequences), so `press` and `type` act as terminal input. `curl http://127.0.0.1:5273/snapshot` returns the screen as text for assertions.

## UX batch keys (all demonstrable in the rig)

- Focus: the focused pane's title is an accent bar with a mark; unfocused titles are dim.
- `?` opens help in the list and transcript; in the composer and filter it types a `?`, and `ctrl+g` or `f1` open help from anywhere.
- `a` toggles the list between active and archived chats (the archived flag is already in the hub's `chats` rows; there is no archive or unarchive method yet).
- The transcript always has a message cursor: a `◀` at the end of the current message's first row (accent colored while the transcript is focused, dim otherwise). It starts on the newest message. Up/Down (or `j`/`k`) move it, `g`/`G` jump to the oldest loaded and the newest.
- `Shift+Up` / `Shift+Down` extend a selection from the cursor over several messages (selected messages show `✓` and an inverse body). `c` copies the selection, or the current message when nothing is selected, in WhatsApp Web layout. `y` is an alias. `space` marks single messages, `esc` clears the selection first and leaves the pane second.
- The footer shows `c copy` (or `c copy 3` with a selection) and `shift+down select` while the transcript is focused. There is no popup context menu: the footer hint plus the key bindings are the discoverable path.
- Fallback when a terminal cannot send Shift+arrow: `v` starts visual mode, then plain `j`/`k` extend the range, `v` or `esc` ends it. Shift+Up/Down arrive as `CSI 1;2 A/B`, Ctrl as `CSI 1;5 A/B`, Alt as `CSI 1;3 A/B`; only the parser side is verified here (the tests feed these exact sequences). From general terminal knowledge, not tested on real terminals: kitty, WezTerm, iTerm2, Ghostty, Alacritty, xterm and Windows Terminal are expected to send them, tmux needs `xterm-keys on`, and the Linux virtual console and some PuTTY modes do not. Use `v` there.
- `Y` copies the chat name from the list or transcript.
- Clipboard: the terminal's OSC 52 copy always goes out, and a platform tool follows when one is available (`hub/src/tui/clipboard.ts`): macOS `pbcopy`; Linux `wl-copy`, then `xclip`, then `xsel` (chosen by `WAYLAND_DISPLAY` and `DISPLAY`); WSL `clip.exe`, then the Linux tools; Windows `clip`; nothing over ssh (OSC 52 only). `clip.exe` gets UTF-16LE with a BOM so accents and emoji survive. The rig has no clipboard: the last copy is shown in the strip under the page, in `/snapshot` as `clipboard`, and in `state.lastCopied`.
- Arrow keys work everywhere `j`/`k` do: the chat list, the transcript cursor, the filter, the emoji picker and the help dialog. In the rig the list highlight is an inverse cell on the terminal's default colors; the page now maps that to its own colors, so the moving highlight is visible (before, it was invisible and arrows looked dead).
- `:sm` in the composer (two or more letters after a colon) opens an emoji picker: up/down pick, `enter` inserts, `esc` dismisses; a typed `:tada:` converts itself. The composer footer shows `:name emoji` and the help dialog explains it.
- Native emoji and IMEs: in a real terminal the macOS picker (ctrl+cmd+space) inserts ordinary text and works. The rig page has an off-screen textarea that receives text which does not come through `keydown` (the native emoji picker, IME composition, dictation) and forwards it as input. Not carried over: IME candidate windows are positioned at the page corner rather than at the composer's caret, and the macOS picker's skin tone and search state are not echoed back.
- `L` (shown as `L login/logout` in the list and transcript footers and in the help dialog) opens the WhatsApp login and logout dialog: `r` QR (half blocks), `c` pairing code, `o` then `y` log out. The rig's fake hub starts linked and a pairing links itself after 20 s. A real hub has no `auth.*` methods yet, so `L` only shows a notice there.

## Platform notes (best effort audit)

Only the clipboard chain is cross-platform today. What would break elsewhere:

- Hub endpoint: the hub publishes a loopback endpoint in a file (`hub/src/hubaddr.ts`), so there is no unix socket path left to get wrong on Windows. The endpoint file holds the port and the transport token, and every client reads it again on every connect.
- State and tokens: `chmod`/mode `0o600`/`0o700` are enforced and checked by `src/onboard/doctor.ts` and `src/cli/daemon.ts`; on NTFS the mode bits are not real, so `wa doctor` would flag them. State lives under `~/.local/state/wa`, config under `~/.config/wa`; there is no `%APPDATA%` handling.
- Session db: `src/onboard/onboard.ts` knows macOS (`~/Library/Application Support/wa`) and everything else as XDG; Windows would get a dotfile path.
- Daemon: `src/cli/daemon.ts` forks a detached child with log fds and stops it with `SIGTERM`; Windows has no SIGTERM handlers and `process.kill` is a hard kill. The sidecar and pair tool are looked up by bare binary name (no `.exe`).
- The TUI itself: raw tty input comes from the tui library, fine in Windows Terminal (ConPTY) and WSL. Shift/Ctrl arrows need a terminal that sends modifier sequences. The preview rig is portable (a loopback endpoint in a temp dir; it needs no named pipe).
- Shell invocations: none in the TUI besides the clipboard tools.
