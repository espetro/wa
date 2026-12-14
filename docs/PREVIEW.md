# Browser preview of the TUI

`cd hub && pnpm preview` starts a dev rig, `hub/scripts/tui-web.ts`, that shows the real wa TUI in a browser. It is for looking at layout and chrome and for driving the TUI with `playwright-cli`. It never shows live data.

## How it works

- The TUI view and keymap run inside `createTestApp`, exactly as `hub/test/tui/tui.test.ts` runs them.
- The data comes from the tests' fake hub (`hub/test/tui/fake-hub-ext.ts`) on a throwaway unix socket in a temp dir, seeded by `hub/test/tui/fixture.ts`. All names and messages are invented: groups, direct chats, unread and mention badges, a long name, CJK and emoji names, a long scrollable thread with wrapped lines, media placeholders, pending drafts and a Spanish chat.
- The styled cell grid is serialized with the xterm palette and streamed to a plain HTML page over SSE. Keys, clicks and the wheel are posted back as terminal bytes.
- There is no vite, no bundler and no worker. The rig is one Node script plus `fake-hub-ext.ts` and `fixture.ts`.

## Safety

The rig never reaches the real hub. It does not import the CLI's socket or token helpers, it hands the TUI the fake socket and token explicitly, and it deletes `WA_SOCKET`, `WA_TOKEN`, `WA_HUB*`, `XDG_RUNTIME_DIR` and `XDG_STATE_HOME` from its environment before the TUI is created. A bogus or real `WA_SOCKET` makes no difference. It binds `127.0.0.1` only and has no mutation surface beyond the in-memory fake hub.

## Options

`pnpm preview -- --port 5273 --cols 120 --rows 36 --lang es`

- `--port` or `WA_PREVIEW_PORT`, default 5273
- `--cols` and `--rows` or `WA_PREVIEW_COLS` and `WA_PREVIEW_ROWS`, default 120x36; use them to check the narrow, normal, wide and short layout tiers
- `--lang` or `WA_LANG`, for the Spanish chrome

## Endpoints

- `GET /` the page, `GET /events` the SSE grid stream, `GET /snapshot` the current grid plus plain text lines
- `POST /input {data}` raw terminal bytes, `/press {shortcut}` a named key such as `ctrl+n`, `/click {x,y}`, `/wheel {x,y,dir}`, `/resize {cols,rows}`

## Driving it with playwright-cli

```
playwright-cli open http://127.0.0.1:5273
playwright-cli press j
playwright-cli press i
playwright-cli screenshot
```

The page forwards `keydown` to the app, so `press` and `type` act as terminal input. `curl http://127.0.0.1:5273/snapshot` returns the screen as text for assertions.

## UX batch keys (all demonstrable in the rig)

- Focus: the focused pane's title is an accent bar with a mark; unfocused titles are dim.
- `?` opens help in the list and transcript; in the composer and filter it types a `?`, and `ctrl+g` or `f1` open help from anywhere.
- `a` toggles the list between active and archived chats (the archived flag is already in the hub's `chats` rows; there is no archive or unarchive method yet).
- `v` selects messages in the transcript: `j`/`k` move, `space` marks, `y` copies, `esc` cancels. `Y` copies the chat name from the list or transcript. The copy goes to the terminal clipboard (OSC 52) and pbcopy on a local Mac. The rig has no clipboard: the last copy is shown in the strip under the page, in `/snapshot` as `clipboard`, and in `state.lastCopied`.
- `:smi` in the composer opens an emoji picker: up/down pick, `enter` inserts, `esc` dismisses; a typed `:tada:` converts itself.
- `L` opens the WhatsApp link dialog: `r` QR (half blocks), `c` pairing code, `o` then `y` log out. The rig's fake hub starts linked and a pairing links itself after 20 s. A real hub has no `auth.*` methods yet, so `L` only shows a notice there.
