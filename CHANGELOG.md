# Changelog

All notable changes to `wa` are recorded here.

## 0.8.0 (2027-01-02)

A feature release for daily use: the command center is contextual, messages can be replied to and deleted, chats can be pinned, and wa can finally ask the phone for messages it missed while offline.

### Added

- `wa refresh` asks the primary phone for the newest messages of recent chats (`RECENT_CONVERSATIONS_ON_DEMAND_REQUEST`); `wa backfill <chat>` asks it for older messages in one chat, paging backwards from the oldest stored message. Both return a structured `{state, ...}` answer (`requested`, `answered`, `timeout`, `offline`, `cooldown`, `in_flight`) and are single-flight with cooldowns in the sidecar. `wa_refresh` and `wa_backfill` expose the same operations to agents over MCP; agents get metadata only and still read content through `wa_read`.
- The command center evaluates every command against the current context — focused pane, open or highlighted chat, cursor message, selection, reply target, draft state — and hides what does not apply. `R` replies to the targeted message with a quoted line above the composer, and `D` opens a delete dialog with "Delete for me" and "Delete for everyone" options; everyone is disabled unless every target is the user's, unrevoked, and inside the client-side window, and WhatsApp stays authoritative on its own rules.
- Pin and unpin a chat from the command center; pinning goes through WhatsApp app state, so the server-side pin rules apply.
- `pin_chat` and `delete_messages` are human-only hub methods; delete for everyone leaves tombstones that render as "message deleted" instead of the original body, and a `messages_deleted` event keeps open transcripts and chat lists current.
- The reply path now sends full quote metadata (`stanzaID`, `participant`, quoted message) for locally known targets, which group replies need.

### Changed

- The old `sync` command is relabeled "Sync chat settings" in the TUI so it no longer masquerades as a message refresh; it still resyncs app state (pins, archives, read marks, mutes, group directory).
- Batched deletes report per-message failures, so a partial delete-for-everyone says exactly which ids WhatsApp refused.

## 0.7.1 (2026-12-31)

A fix release for the chat directory and the TUI: real group names, communities, a sidebar preview, and faster startup.

### Added

- The chat list previews the highlighted chat: moving the cursor shows that conversation's latest messages in the transcript pane without opening it and without marking it read. The title bar marks the pane as a preview.
- Communities appear in the chat list and the directory tab with their real names and group counts; `communities` and `community.info` are now hub methods.
- `/` in the list pane opens the chat filter again.
- Footer hints are centered and color-coded: the shortcut key in the accent color, the label muted.

### Fixed

- Groups that were left show `Group <jid>` even after the directory learned their name; the directory name now wins, unnamed groups get one bounded `GetGroupInfo` backfill per sync instead of an IQ per row, and `chatName` checks the directory before asking WhatsApp.
- `group_count` counted the wrong table and always reported 0.

### Changed

- `wa daemon start` no longer blocks on sidecar extraction: the hub endpoint publishes first and the sidecar comes up in parallel behind a mutex.
- Warm sidecar starts skip the 18 MB re-hash through a `.verified` marker, and the extracted sidecar lives in a per-machine cache (`$XDG_CACHE_HOME/wa`, `~/Library/Caches/wa`) shared by every profile instead of per state directory.

## 0.7.0 (2026-12-30)

The release that rebuilds the TUI around the tui 0.5 behavior model, adds `wa unlink`, and makes startup and testing faster.

### Added

- `wa unlink` signs the device out: the sidecar sends the unlink IQ and wipes the device store. The same flow is in the command center under "log in / log out", and `auth.state`/`auth.login`/`auth.logout` are now hub methods.
- The chat list groups chats into collapsible sections (Pinned, Communities, Groups, Chats, Archived) with a sticky section header while scrolling, and type-to-jump between chats.
- The command center scrolls with pageup/pagedown/home/end and answers the mouse: wheel scrolls, click selects a command, click outside closes.
- Up-arrow at the top of the composer recalls what was sent, per chat.
- A browser e2e rig (`pnpm -C hub e2e`) runs the compiled binary in a PTY behind a bridge, renders it through wterm in Chromium, and drives it with real keys and mouse. A sandbox sidecar emulator serves a seeded fixture, so the suite needs no WhatsApp account.

### Changed

- The chat list, the command center and the composer are built on the tui 0.5 behavior model (`createList`, `createInputHistory`), which also upgrades the library to 0.5.3.
- The native build runs through `hub/vite.config.ts` (`pnpm -C hub build:native`); `scripts/build.mjs` is gone and the flags are environment variables.
- The sidecar syncs the group directory on connect, so community groups appear without re-pairing.
- The extracted sidecar binary is cached once per machine (`$XDG_CACHE_HOME/wa`, `~/Library/Caches/wa` on macOS, `%LOCALAPPDATA%\wa\cache` on Windows) instead of once per state dir.

### Fixed

- Messages you send appear in the transcript: the sidecar now records its own sends, and the composer echo is replaced by the real row when it arrives.
- A mouse click can no longer leave keyboard focus on a pane that does not own the keys.
- `wa daemon start` publishes the hub endpoint before the sidecar finishes extracting, and warm starts skip re-hashing the 18MB binary.

## 0.6.2 (2026-12-28)

The release that fixes the TUI: group names, live refresh, health in the base screen, a working archive and a command palette.

### Fixed

- A chat first seen through a live message event lost its group nature, so the chat list showed the raw JID instead of the group name. The group flag is now derived from the `@g.us` suffix.
- The TUI did not show the last messages until it was restarted. The hub's live events carry the message but not the conversation state around it, so the TUI now re-reads the chat list and the open transcript every five seconds. The cursor, the selection and the composer are left alone.
- The health information was only in the `health` dialog. The status bar now carries the last-updated stamp straight from the client's health, the time when it is today and the day and the time when it is not.

### Added

- `A` archives the chat under the cursor and unarchives it again. The archive flag is WhatsApp app state, so it travels to the phone the same way the read receipt does.
- `ctrl+k` opens the command palette: every command, filtered by what is typed. It is the way to a command the footer does not show, and the footer keeps listing the ones that apply to what is selected.

## 0.6.1 (2026-12-25)

The release that drops the Intel Mac build and keeps the Windows build best-effort.

### Changed

- macOS is arm64 only. The `darwin-x64` asset is gone: an Intel Mac runs the `darwin-arm64` binary under Rosetta 2, so a separate Intel build is no longer shipped. `install.sh` picks the arm64 archive on an Intel Mac automatically.

### Windows

- The release workflow fetches the scriptc runtime pack for the Windows target from npm (`@scriptc/runtime-win32-x64-msvc`), so the build has the pack it needs to link. The Windows job is best-effort and does not gate the release: a scriptc frontend limitation on the Windows host islands `@chttp/mcp`, `@cutils/cli` and `uqr` and the build fails with SC1090 at the import sites, which is a compiler diagnostic and not a defect in this tree. A release can publish without the Windows archive, and the published set is the assets that exist.

## 0.6.0 (2026-12-24)

The release that makes the directory a surface. Contacts, groups and communities are readable without a live session, and the tool surface an agent sees is twelve tools instead of fifteen.

### Added

- The directory: contacts, groups, participants and communities. `wa groups`, `wa group info <group>`, `wa group participants <group>` are the CLI, `groups`, `group.info` and `group.participants` are the protocol methods, and the TUI gains a directory pane (`ctrl+d`) with tabs for contacts, groups and communities.
- Snapshots: `wa snapshot export --out <dir>` writes the metadata store to a directory and `wa snapshot import <dir>` reads it back. The sidecar serves that store in offline mode (`--offline`, `WA_SIDECAR_OFFLINE=1`), so a snapshot is readable without contacting WhatsApp.
- The MCP tools carry annotations: `readOnlyHint`, `destructiveHint` and `idempotentHint`, a title, and an `outputSchema` on the tools that return structured data. `wa_account_status` and `wa_account_create` / `wa_account_update` are kept as aliases of `wa_account_list` and `wa_account_upsert`, so an older client keeps working.
- The help is generated from the command table, with unknown-command suggestions and per-command options.

### Changed

- The CLI is built on `@cutils/cli`: a declarative command table, typed options, generated help. The exit code contract is unchanged (0 ok, 1 error, 2 usage, 3 the thing is not there).
- The MCP server is built on `@chttp/mcp`.
- The native binary is built with scriptc 0.6.0.

### Fixed

- `--profile` is honored by every command that acts as an account, not only the ones that named it.
- `wa daemon run` runs the daemon in the foreground instead of reporting its status.
- `wa account create` and `wa account update` accumulate every `--read-chat`, `--read-field` and `--draft-chat` instead of keeping only the last one.
- The sidecar commands answer in JSON when stdout is a pipe, like every other command.
- `wa account update --may-send` is refused for an agent account with the reason, instead of being silently ignored.

## 0.3.0 (2026-12-22)

The release that makes sending a configuration, not a code path. A client may be read-only and still write: the work goes into a durable outbox, and a person opening the TUI later finds it waiting and sends it.

### Added

- The interaction mode is configuration, not a code path. `r` (read-only) and `rw` (read-write), set per device, per surface and per account in `~/.config/wa/config.json`, or with `WA_MODE`, `WA_MODE_DEVICE`, `WA_MODE_TUI`, `WA_MODE_CLI` and `WA_MODE_MCP`. The default is `r`. The effective mode of a client is the narrowest of the device, the surface and the account.
- A durable message queue (the outbox). A read-only surface may still queue a message, and a person opening the TUI later finds it waiting and sends it. `wa queue list`, `wa queue cancel` and `wa queue send` are the CLI; `queue.put`, `queue.list`, `queue.cancel`, `queue.send` and `queue.mode` are the protocol methods.
- Queued messages can be scheduled: `wa send <chat> <text> --send-after <seconds>`. The window matches WhatsApp's own scheduled messages, at least ten minutes out, at most fourteen days, and at most thirty scheduled messages per chat.
- `docs/WARMUP.md`: why the post-pairing warmup window exists, with the state-of-the-art references behind it.

### Changed

- `wa send` queues the message instead of sending it when the surface's mode is `r`, and sends it when the mode is `rw`. The `status` reply carries the resolved `mode`.
- The sidecar's send permission follows the resolved device mode: the default mode is `r`, so the sidecar is read-only until the config says `rw`. `WA_SIDECAR_ALLOW_SEND=1` and `=0` still override it.

### Fixed

- The stray merge marker in `docs/SIDECAR.md` is gone.

## 0.2.2 (2026-12-20)

A patch release that makes `wa pair` leave a working link behind.

### Fixed

- `wa pair` no longer deletes the running sidecar's endpoint file when it exits. The pair process shares the `sidecar.addr` path but never publishes an endpoint, and its shutdown removed the file the live sidecar had published, so the doctor reported a sidecar that was alive with no endpoint and nothing could reach it.
- `wa pair` restarts the sidecar after the link is verified. A sidecar that was already running opened the session store before the pairing wrote the device into it, so it held no linked device in memory and never connected, and the phone stalled at "keep app open on both devices". The history probe now reads the sidecar that holds the new device.
- The hub brings a sidecar back when its endpoint file disappears. The adapter retries a missing endpoint inside its event loop, so the factory that ensures a sidecar was never re-invoked; the unreachable hook is wired to it now.

## 0.2.1 (2026-12-19)

A patch release that makes every surface tell the truth about the device.

### Fixed

- The doctor reads the device state from the live hub instead of the record of an earlier link, so a device that WhatsApp logged out is no longer reported as "linked and not logged out" next to "no device is linked". The historical record stays in the onboard line, where it belongs.
- The link state is decided once, in `hub/src/linkstate.ts`, and shared by the doctor, the health hint `wa status` prints, the `action` field of the status reply and the refusal inside `wa pair`. A device that is linked now, a device that was linked once and lost the link, an install where no device was ever linked and an install that cannot be reached are four states, and the wording follows them.
- The command every surface names is the command that runs there: `wa pair --force` on an install where a device was linked before, plain `wa pair` on an install where none ever was. `wa status` used to name `wa pair` on a box where `wa pair` is refused.
- A fresh install pairs with plain `wa pair`. The session store file is not evidence that a device was linked: every sidecar start creates it, so on a new machine the file was there before any device was linked and `wa pair` refused to pair at all. `wa pair` pairs over a store file that holds no device now, backing the old file up and moving it aside the way `--force` does. A device that was linked is still never replaced without `--force`.
- The status hint no longer claims that WhatsApp logged a device out on an install where no device was ever linked, and it no longer asks for a device to be unlinked on the phone when there is none.
- The doctor's `logged_out` fact is the same fact as the health state `logged_out` ("no linked session: pair first"), so the two cannot disagree about the same box.
- The warmup line is only reported when a device is linked; otherwise it says the window starts with the next link.

## 0.2.0 (2026-12-19)

The release that brings Windows along, moves the transport to one shape everywhere, and gives the interface and the agents the parts they were missing.

### Added

- A native Windows x64 build. `wa.exe` is built on `windows-latest` and published as `wa-<version>-windows-x64.zip`, which holds exactly that one file. A release now publishes seven assets: the five macOS and Linux tarballs, the Windows zip, and one `SHA256SUMS` manifest covering all six archives. The installers live in the repo and are linked from the README; they download the archives from the release.
- A native Windows installer, `install.ps1`. It downloads the Windows zip, verifies its SHA-256 against the release manifest, refuses an archive that holds anything other than `wa.exe`, installs it into `%LOCALAPPDATA%\Programs\wa` and offers to put that directory on the user `PATH`. It needs no WSL2 and no administrator rights. The old WSL2 installer is kept as `install-wsl.ps1`.
- One transport on every platform: loopback TCP. The daemon binds `127.0.0.1` on a port the operating system picks and publishes the host, the port and a transport token in an endpoint file (`<state dir>/hub.addr`, `<state dir>/sidecar.addr`). Every connection presents the token as its first line before it may speak the protocol, and the comparison is constant time. A TCP port has no `0600` mode, so the token is the access control. The endpoint file is written `0600` inside a `0700` directory, and it is written to a temporary name and renamed, so a client never reads half an endpoint. The unix socket and the socket path are gone. See `docs/TRANSPORT.md`.
- `wa daemon restart` restarts the hub in place and prints the old and the new pid.
- Accounts: `wa account create|list|select|update|delete|status`. An account is the set of capabilities a client acts as. An agent account may read and draft, only the human account sends, and there is no way to give an agent account send rights. The account name is positional and the capabilities are named (`--read-chat`, `--read-window`, `--read-field`, `--draft-chat`). The MCP server has the same operations (`wa_account_create`, `wa_account_list`, `wa_account_select`, `wa_account_update`, `wa_account_delete`, `wa_account_status`), and the TUI has an accounts dialog that lists the accounts and switches between them, so the terminal and the agents act as the same account.
- `wa token create|list|revoke` mints and revokes the agent tokens. The human token cannot be revoked: it is the credential of the person at the keyboard.
- A client health model, served as the `health` hub method. `wa status`, the `wa_status` MCP tool, the TUI status bar and the TUI health dialog report the same eight states (logged out, connecting, reconnecting, syncing, ready, error, sidecar down, disconnected), each with the next command to run.
- `wa sidecar status` and `wa sidecar restart`. The restart is a sequenced stop, install, start and verify handoff with a rollback, and the hints for the reconnecting and error states point at it. `wa doctor --repair` does the same repair before it reports.
- `docs/USER-FLOWS.md`: every user flow as a graph of actions and states, with what is implemented and what is not. The document is generated from the registry, and a test keeps the two in agreement.
- `wa version` prints the version baked into the binary, and the doctor reports it too.
- `wa-sidecar linked --session-db <path>` reports whether the session store holds a linked device. `wa pair` uses it to confirm the link instead of trusting the exit code of the pair process, and `wa pair` now names the session path and points at `wa doctor` when it refuses to re-pair.
- The seven locales cover the new dialogs and the new states: the health dialog, the accounts dialog, the sidecar states and the endpoint states are translated like the rest of the chrome.
- The installers resolve `latest` into a version before they download anything: the asset name holds the version and no release publishes a `wa-latest-...` archive, so the version is looked up through the GitHub API. When it cannot be resolved the installer says so and tells you to pin a version, instead of failing later with a bare download error. `install.sh --latest-api-url` and `install.ps1 -LatestApiUrl` point the lookup somewhere else, which is how the CI fixture serves it offline.

### Changed

- The unix socket is gone and the endpoint file replaces it. A client now tells the endpoint states apart: `missing` (no endpoint published), `unreadable` (the file is there but cannot be used), `published` (the endpoint is named and nothing answers on it), `refused` (something answers and does not accept the transport token) and `alive` (the endpoint answers and accepts the token). Each one has the command that repairs it. Every client error names the path it looked at, because a bare "connection refused" is not an answer a user can act on.
- `wa doctor` names the sidecar failures apart: `connected`, `up` (the sidecar answers but WhatsApp is not linked) and `unreachable` (nothing answers on the published endpoint), each with the reason and the command that repairs it. Every WARN and FAIL line ends with the exact command that fixes it.
- The hub asks the sidecar to stop over its own transport instead of signalling it, because a signal is not deliverable on every platform. The signal is the fallback, and only after the identity check passed. `wa daemon stop` works on Windows for the same reason.
- The hub owns the sidecar's lifetime: it starts one when there is none and replaces one that is gone. So `wa sidecar stop` stops the sidecar wa started, but the stop lasts while the hub is stopped. And `wa sidecar restart` under the transport stops and replaces a sidecar of ours that does not answer, instead of waiting for it, because there is no socket left to restore.
- A pid is only ours when its command line says so: the binary has to be `wa-sidecar`, the command has to be `serve`, and the endpoint file in the command line has to be ours. A recycled pid, a sidecar of another installation and a process of another tool all fail that check, and nothing is signalled. When the endpoint answers but the process on it is not ours, `wa sidecar stop` says so and leaves it alone.
- `WA_SOCKET` and `WA_SIDECAR_SOCKET` are still read as aliases for the two endpoint paths. The name is left over from the unix socket days; the value names an endpoint file, not a socket. The explicit names (`WA_HUB_ADDR`, `WA_SIDECAR_ADDR`) win.

### Fixed

- The link between the hub and the sidecar can no longer break because a socket file disappeared under a live listener, which is what the operating system does to the per-user temporary directory. The transport is a published port with a token, so there is no file to lose.
- The session database and its SQLite siblings are created `0600` inside a `0700` directory, and an existing world readable database is tightened when the sidecar opens it. The sidecar runs with a private umask so the `-wal` and `-shm` files are private too. `wa doctor` checks the file, the siblings and the directory, and says where the database really lives.
- The shipped binary reported `dev` as its version, because the version was read from the environment at runtime and never baked in. It is baked in now, and `wa version` prints it.
- A client that acts as an account resolves that account the way every other path resolves it: the flag, then `WA_PROFILE`, then the selected account, then the human one. `wa mcp` connected as the human whatever the environment said, so an agent's MCP session held the human's powers over the accounts. The account and token tools are now refused by the account the session acts as, not only by the credential it holds.
- The hub starts the sidecar again when the one it had is gone, and every client reads the endpoint file again on every connect, so the daemon follows the sidecar to its new port.
- The old listener no longer unlinks the socket file of the listener that replaced it.

### Known limitations

- The Windows TUI has not been run on a Windows console, and pairing a phone on Windows is not covered by a test.
- The doctor names the per-user directory ACL as the access control on Windows, but it does not read the ACL. That check is a claim, not a measurement.
- Only x64 is built for Windows.
- Automated verification uses fixture hubs and fake sidecars. No automated check pairs a live WhatsApp account, so the first real link of `0.2.0` has to happen by hand.
- `wa` uses an unofficial WhatsApp client (`whatsmeow`), so account restriction or ban risk cannot be eliminated. Sending is gated by a read-only warmup of two days after pairing, the SendGuard rate limits, and `WA_SIDECAR_ALLOW_SEND=1`. The window is two days by default and `WA_WARMUP_DAYS` changes it.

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
