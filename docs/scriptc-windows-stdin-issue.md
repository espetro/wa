# Draft issue for vercel-labs/scriptc — owner approval required before posting

**Title:** Windows: `process.stdin` never receives arrow keys — `setRawMode` misses `ENABLE_VIRTUAL_TERMINAL_INPUT`

**Body:**

On Windows, a scriptc-compiled program's `process.stdin` cannot receive arrow keys (or any non-character console input) inside a real console — conhost, Windows Terminal, or ConPTY. Plain characters arrive, but `\x1b[A` / `\x1b[B` and other special keys never do, so any TUI built on scriptc loses its arrow-key navigation on Windows.

**Root cause.** Two halves in `packages/runtime/src`:

1. `scr_process_stdin_set_raw_mode` (`scr_lib.c`, `_WIN32` branch) clears `ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT` but never sets `ENABLE_VIRTUAL_TERMINAL_INPUT`. Its comment says it translates libuv's `uv_tty_set_mode(UV_TTY_MODE_RAW)` — libuv sets that flag, which is what makes the console synthesize `\x1b[A`-style sequences for `ReadFile`.
2. stdin is read with `read(0)`/`ReadFile`, which returns only characters. Arrow keys arrive as console `INPUT_RECORD`s with no character field, so without VT input they are structurally undeliverable.

**Reproduction.** A minimal scriptc program that prints `isTTY`, calls `setRawMode(true)`, and echoes `data` chunks, run inside ConPTY (pywinpty) on `windows-latest`, sent `\r`, `k`, `j`, `\x1b[A`, `\x1b[B`:

- scriptc binary: `isTTY:true`, `hasSetRawMode:true`, `isRaw:false` after `setRawMode(true)`; received `"\rkj"` batched and `"q"`, never any escape sequence.
- Node 24 in the same ConPTY: `isRaw:true`, received `"\rkj\u001b[A"` then `"\u001b[B"` — every key intact.

The same scriptc probe run under a POSIX pty delivers everything correctly, so this is specific to the Windows console input path.

**Suggested fix.** In the `_WIN32` branch of `scr_process_stdin_set_raw_mode`, OR `ENABLE_VIRTUAL_TERMINAL_INPUT` into the mode when entering raw mode (the saved-mode restore already handles returning it). That single flag makes `ReadFile` return VT sequences for special keys, matching what Node/libuv applications already get on Windows.

Happy to open a PR with the change and a corpus program if useful.
