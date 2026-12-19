wa 0.2.0

WhatsApp in the terminal, with more of it than 0.1.0 had. This release adds a native Windows build, moves the hub and the sidecar onto a loopback TCP transport with a token handshake on every platform, adds a client health model, and adds accounts you can switch between.

What is in it

- `wa status`: a structured client health model, served as the `health` hub method. `wa status`, the `wa_status` MCP tool and the TUI status bar report the same eight states (logged out, connecting, reconnecting, syncing, ready, error, sidecar down, disconnected) with the next command to run. The TUI has a health dialog on `H`.
- `wa sidecar status` and `wa sidecar restart`: a sequenced stop, install, start and verify handoff with a rollback, and the hints for the reconnecting and error states point at it. The hub owns the sidecar's lifetime, so a stopped sidecar comes back while the hub is running, and the restart replaces a sidecar of ours that does not answer instead of waiting for it.
- `wa daemon restart`: restarts the hub in place and prints the old and the new pid.
- `wa account create|list|select|update|delete|status`: the accounts a client acts as. An agent account reads and drafts, only the human account sends, and there is no way to give an agent account send rights. The MCP server has the same operations, and the TUI has an accounts dialog that lists the accounts and switches between them, so an account can be switched from any of the three. `wa token create|list|revoke` mints and revokes the agent tokens. The human token cannot be revoked.
- Loopback TCP: the hub and the sidecar talk over 127.0.0.1 and a token handshake now, on every platform. The daemon publishes its endpoint in a file with the token inside it, and a connection without the token is refused. The unix socket is gone.
- `wa doctor`: every WARN and FAIL line ends with the command that fixes it, the three sidecar failures are told apart (connected, up but not linked, unreachable), and a published endpoint is told apart from a missing one, an unreadable one, one nothing answers on and one that refuses the token. The session database and its SQLite siblings are created 0600 inside a 0700 directory, and the doctor says where the database really lives.
- `wa version` prints the version baked into the binary.
- The installers resolve `latest` into a concrete version before they ask for the archive, because the archive name carries the version and no release publishes a `wa-latest-...` file. When the version cannot be resolved they say so and tell you to pin one.
- The interface: the health dialog on `H`, the accounts dialog on `@` and the help on `?` are new, and the seven locales (English, Spanish, German, French, Brazilian Portuguese, Hindi, Simplified Chinese) cover them like the rest of the chrome.
- `docs/USER-FLOWS.md`: every user flow as a graph of actions and states, with what is implemented and what is not. The document is generated from the registry, and a test keeps the two in agreement.

Install

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/wa/main/install.sh | sh
```

or with mise:

```sh
mise use -g github:espetro/wa
```

If your mise setup refuses a release that is younger than a day, pin the version:

```sh
mise use -g github:espetro/wa@0.2.0
```

Windows has a native build now:

```powershell
irm https://raw.githubusercontent.com/espetro/wa/main/install.ps1 | iex
```

It installs into `%LOCALAPPDATA%\Programs\wa` and offers to put that directory on your PATH. It needs no WSL2 and no administrator rights. The old WSL2 path is still there as `install-wsl.ps1`:

```powershell
irm https://raw.githubusercontent.com/espetro/wa/main/install-wsl.ps1 | iex
```

All installers check the archive against the published SHA-256 manifest before writing anything, and none of them uses sudo.

Upgrading from 0.1.0

The daemon and the sidecar moved from a unix socket to a published endpoint, so the running daemon of 0.1.0 has to be replaced:

```sh
wa daemon stop
wa daemon start
```

Nothing else moves. The session database with the device keys stays where it is (`~/Library/Application Support/wa/session.db` on macOS, `$XDG_STATE_HOME/wa/session.db` or `~/.local/state/wa/session.db` on Linux, `%LOCALAPPDATA%\wa\session.db` on Windows), the tokens stay in the state directory, and there is no re-pairing and no new token to mint. The endpoint files are new: `hub.addr` and `sidecar.addr` in the state directory.

Archives

| Asset | Notes |
|---|---|
| `wa-0.2.0-darwin-arm64.tar.gz` | macOS on Apple Silicon, smoke tested on the build runner |
| `wa-0.2.0-darwin-x64.tar.gz` | macOS on Intel, cross compiled and format checked |
| `wa-0.2.0-linux-x64-gnu.tar.gz` | Linux x64 with glibc, smoke tested on the build runner |
| `wa-0.2.0-linux-x64-musl.tar.gz` | Linux x64 static, smoke tested on the build runner |
| `wa-0.2.0-linux-arm64-gnu.tar.gz` | Linux ARM64 with glibc, cross compiled and format checked |
| `wa-0.2.0-windows-x64.zip` | Windows x64, holds exactly `wa.exe` |

Each archive holds one executable `wa`. The release attaches `SHA256SUMS`, which covers the six archives. The installers live in the repo and are linked from the README; they download the archives from the release.

What to know before you pair

- wa uses an unofficial WhatsApp client (`whatsmeow`). Sending stays off for two days after pairing, because a fresh unofficial client that starts messaging right away is what WhatsApp restricts. Sending also needs `WA_SIDECAR_ALLOW_SEND=1` on the sidecar and goes through the SendGuard rate limits. The window is two days by default and `WA_WARMUP_DAYS` changes it.
- wa never re-pairs on its own. If WhatsApp logs the device out, unlink it from your phone and pair again by hand. `wa status`, `wa doctor` and the MCP status tool say so when it happens. A re-link starts the two-day window over.
- No automated check pairs a live account, so the first real link of 0.2.0 happens on your side.
- The unix socket is gone. The daemon and the sidecar publish an endpoint file instead, in the same state directory as before. There is nothing to migrate.

What is not proven yet

- The TUI has never run on a Windows console.
- Pairing a phone on Windows is not covered by a test.
- On Windows the doctor names the per-user directory ACL as the access control, but it does not read the ACL. That check states the design, it does not verify it.
- Only x64 is built for Windows.

Full notes are in [CHANGELOG.md](https://github.com/espetro/wa/blob/v0.2.0/CHANGELOG.md), install details in [docs/INSTALL.md](https://github.com/espetro/wa/blob/v0.2.0/docs/INSTALL.md).