# Changelog

All notable changes to `wa` are recorded here.

## Unreleased

### Added

- `wa sidecar restart` brings an unreachable sidecar back, and `wa doctor --repair` does the same repair before it reports. Neither ever signals a process wa did not start: the pid file is only trusted when the process is a `wa-sidecar serve` on wa's own socket, and anything else is reported with the command to stop it by hand.
- `wa status`, the MCP `wa_status` tool and `wa doctor` now tell the three sidecar failures apart: `connected`, `up` (the sidecar answers but WhatsApp is not linked) and `unreachable` (nothing answers on the socket), each with the reason and the command that repairs it.
- Every WARN and FAIL line of `wa doctor` ends with the exact command that fixes it.
- `wa version` prints the version baked into the binary, and the doctor reports it too.
- `wa-sidecar linked --session-db <path>` reports whether the session store holds a linked device. `wa pair` uses it to confirm the link instead of trusting the exit code of the pair process, and `wa pair` now names the session path and points at `wa doctor` when it refuses to re-pair.

### Fixed

- The sidecar re-creates its unix socket when the file disappears underneath a live listener, which is what the operating system does to the per-user temporary directory. The old listener no longer unlinks the socket file of the listener that replaced it.
- The hub re-dials the socket path when a request finds nothing listening, and starts a sidecar again when the one it had is gone.
- The session database and its SQLite siblings are created 0600 inside a 0700 directory, and an existing world readable database is tightened when the sidecar opens it. `wa doctor` checks the file, the siblings and the directory, and says where the database really lives.

### Known limitations

- The sidecar socket still lives in the per-user temporary directory, which the operating system purges from time to time. The sidecar now survives that, but moving the socket to a directory that is not purged needs a migration. See `docs/SOCKET-PATH.md`.

## 0.1.0 (2026-12-17)

First public release. `wa` ships as one native executable with the Go `whatsmeow` sidecar embedded inside it. You do not need Node or Go installed to run a release binary.

### Added

- Native single binary built with scriptc 0.5.2. The Go sidecar is compiled with `CGO_ENABLED=0`, embedded as a gzip payload, and extracted on first use to `$XDG_STATE_HOME/wa/bin/<sha16>/wa-sidecar` after a SHA-256 check.
- Three-pane terminal UI (`wa tui`) built on `vercel-labs/tui` with keyboard, mouse, and trackpad support, vim-like modes, and an in-app help dialog (`?`). The chrome is translated into English, Spanish, German, French, Brazilian Portuguese, Hindi, and Simplified Chinese, using table-driven dates so static musl builds work without ICU.
- CLI commands for reading and managing WhatsApp from a script or terminal: `status`, `chats`, `read`, `search`, `watch`, `draft put|list|discard`, `send`, `token create`, `pair`, `doctor`, `daemon run|start|stop|status`, `sidecar status|start|stop`, `migrate`, and `import nchat`.
- Pairing by phone number (`wa pair --phone +NN...`) with an 8-character pair code, or by terminal QR code (`wa pair --qr`). Both paths share one QR renderer with the TUI, refresh as WhatsApp rotates the code, refuse to overwrite an existing session unless `--force` is passed, and report history sync progress before exiting.
- Read-only status and sync reporting (`wa status`, `wa sidecar status`, `wa doctor [--bundle <dir>]`) covering hub reachability, sidecar connection, session database, onboarding identity, and send warmup state.
- MCP server over stdio (`wa mcp`, protocol `2025-03-26`) with read tools (`wa_status`, `wa_chats`, `wa_read`, `wa_search`) and draft tools (`wa_draft_put`, `wa_draft_list`, `wa_draft_discard`). Agents can prepare drafts for a human to review and send; there is no MCP send or approve tool.
- Verified installers: `install.sh` for macOS and Linux, and `install.ps1` for installing the Linux build inside WSL2 on Windows. Both verify SHA-256 checksums before installing and never use `sudo`.
- A CI job that serves a fixture release over local HTTP and exercises both installers against it on every push, including checksum verification, a tampered-archive rejection, and a PowerShell syntax and download check of `install.ps1`.
- Release packaging for five targets (`linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `darwin-arm64`, `darwin-x64`). A release publishes exactly eight assets: the five `.tar.gz` archives, one `SHA256SUMS` manifest covering them, and the two installers. Raw binaries and per-asset `.sha256` files are internal build artifacts and are not published.
- Release gates in CI and locally: `scripts/native-smoke.sh` exercises the compiled binary on an isolated state root, and `scripts/release-diagnostics.mjs` checks compiler warnings, type-boundary copy semantics, JSON key order, capability truthfulness, daemon PID validation, unknown-command handling, and compiled TUI behavior against the Node oracle.
- `wa status` (human output and `--json`), `wa doctor` (new `device` check), and the MCP `wa_status` tool now report when WhatsApp has logged the device out, and they say what to do about it (unlink the device on your phone, then run `wa pair` again). `wa` never re-pairs on its own.

### Fixed

- `wa watch` no longer drops hub events that arrive in the same chunk as the subscribe ack, and an interrupt during the first events now exits cleanly instead of killing the process.
- CLI tests now bound and unconditionally tear down spawned `wa` child processes, and the fake hub destroys open sockets on close, fixing a hang in the Node 24 CI suite.
- The compiled TUI keeps the library-derived `ScrollArea` API identity so Up and Down move the message cursor instead of only scrolling the viewport.
- Policy, draft, and projection JSON keys are canonicalized so Node and native builds produce identical key order.
- `wa daemon stop` refuses to signal PIDs that are not a `wa` binary or the Node development entrypoint, and unknown commands are rejected before any state is created on disk.
- Capability reporting matches the sidecar protocol: `send` and `reply` reflect `send_allowed`, `markRead` is always available, and the unsupported `schedule` capability was removed.
- Release archives store `wa` with mode `0755`. mise extracts an archive exactly as it is stored, so a tarball without the executable bit installs a binary that cannot run.

### Known limitations

- Automated verification uses fixture hubs and fake sidecars. No automated check pairs a live WhatsApp account, so the first real link of `v0.1.0` has not been exercised in CI.
- Windows has no native binary. Run `wa` under WSL2 (`linux-x64-musl` on x64, `linux-arm64-gnu` on ARM64).
- `linux-x64-gnu`, `linux-x64-musl`, and `darwin-arm64` pass `scripts/native-smoke.sh` on their build runners. `linux-arm64-gnu` and `darwin-x64` are cross-compiled and format-checked with `file` only.
- `wa` supports `--help` but has no `--version` flag yet. `WA_VERSION` is stamped into the embedded sidecar at build time.
- `wa` uses an unofficial WhatsApp client (`whatsmeow`), so account restriction or ban risk cannot be eliminated. Sending is gated by a read-only warmup, SendGuard rate limits, and `WA_SIDECAR_ALLOW_SEND=1`.
