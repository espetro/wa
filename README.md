# wa

WhatsApp from the terminal. One native binary holds a three-pane TUI for you, a CLI and MCP server for your agents, and an embedded Go sidecar built on `whatsmeow`.

## What you get

- `wa tui`: a three-pane chat interface with vim-like keys, mouse and trackpad scrolling, draft review, and translations for English, Spanish, German, French, Brazilian Portuguese, Hindi, and Simplified Chinese.
- `wa <command>`: read chats and messages, search, stream live events as NDJSON, and manage drafts from a shell or script.
- `wa mcp`: a stdio MCP server that lets an agent read chats and prepare drafts. Agents cannot send or approve; you review and send from the TUI.
- One file to install: the Go sidecar is embedded in `wa`, checksum-verified, and extracted on first use. No Node or Go runtime is needed.

## Platforms

| Platform | Build | How it runs |
|---|---|---|
| macOS (Apple Silicon) | `darwin-arm64` | Native |
| macOS (Intel) | `darwin-x64` | Native |
| Linux x64 (glibc 2.34+) | `linux-x64-gnu` | Native |
| Linux x64 (Alpine, musl, or static) | `linux-x64-musl` | Native |
| Linux ARM64 (glibc 2.34+) | `linux-arm64-gnu` | Native |
| Windows 10/11 x64 | `windows-x64` | Native. The hub and the sidecar serve a loopback endpoint with a token. |
| Windows 10/11 (WSL2) | `linux-x64-musl` or `linux-arm64-gnu` | Inside WSL2, for setups that cannot run the native binary yet. |

## Install

### macOS and Linux (`install.sh`)

```sh
curl -fsSL https://github.com/espetro/wa/releases/latest/download/install.sh | sh
```

The script detects your OS, CPU, and libc, downloads the `.tar.gz` archive, verifies its SHA-256 against the release `SHA256SUMS` manifest, checks that the binary runs, and installs it to `~/.local/bin/wa` without `sudo`. To pin a version or change the destination:

```sh
curl -fsSL https://github.com/espetro/wa/releases/download/v0.2.0/install.sh | sh -s -- --version 0.2.0 --install-dir ~/.local/bin
```

Every release publishes exactly ten assets: the five `.tar.gz` archives for the macOS and Linux targets, one `windows-x64.zip` for Windows, one `SHA256SUMS` manifest covering the six archives, and the three installers (`install.sh`, `install.ps1`, `install-wsl.ps1`).

### Windows (`install.ps1`)

```powershell
Invoke-WebRequest -Uri https://github.com/espetro/wa/releases/latest/download/install.ps1 -OutFile install.ps1
.\install.ps1
```

The native installer downloads `wa-<version>-windows-x64.zip`, verifies its SHA-256 against the release `SHA256SUMS` manifest, checks that the archive holds exactly `wa.exe`, installs it to `%LOCALAPPDATA%\Programs\wa`, and offers to put that directory on your user `PATH`. It needs no WSL2, no `sudo`, and no administrator rights. The WSL2 path is still available as `install-wsl.ps1`. See [docs/WINDOWS.md](docs/WINDOWS.md) for how the Windows transport works and what is still unproven there.

### mise

```sh
mise use -g github:espetro/wa@0.2.0
```

mise picks the archive for your platform from the GitHub release, verifies its digest, extracts `wa`, and puts it on your mise PATH. The archive stores `wa` with the executable bit set, because mise extracts it exactly as it is stored.

### Windows (PowerShell + WSL2)

`wa` talks over a loopback TCP endpoint with a token on every platform, and the native `windows-x64` binary is the primary Windows path. The WSL2 path uses `install-wsl.ps1` and is available for setups that cannot run the native binary. From PowerShell:

```powershell
Invoke-WebRequest -Uri https://github.com/espetro/wa/releases/latest/download/install-wsl.ps1 -OutFile install-wsl.ps1
.\install-wsl.ps1
```

This downloads the static `linux-x64-musl` tarball (or `linux-arm64-gnu` on ARM64), verifies it with `Get-FileHash`, and extracts `wa` into `$HOME/.local/bin` inside your default WSL2 distribution. If WSL2 is missing, the script prints the `wsl --install -d Ubuntu` command to run first. See [docs/INSTALL.md](docs/INSTALL.md) for `-Distro`, `-InstallDir`, manual installs, and building from source.

## Quickstart

Link your phone once with an 8-character pair code (recommended):

```sh
wa pair --phone +15550000001
```

Or link by scanning a QR code rendered in your terminal:

```sh
wa pair --qr
```

Enter the pair code in WhatsApp under Linked devices -> Link with phone number, or scan the QR code under Linked devices -> Link a device. `wa pair` waits for the device link and reports history sync progress (`pair: syncing history (N chats, M messages)`) before saving a session backup. If a session already exists, `wa pair` refuses to overwrite it unless you pass `--force`.

Then open the TUI:

```sh
wa tui
```

`wa tui` starts the hub daemon and the embedded sidecar automatically. Right after linking, WhatsApp delivers history in the background; `wa status` and `wa sidecar status` show whether the session is connected.

If the endpoint ever goes missing, `wa status` says which of the three states the stack is in: `connected`, `up` (the sidecar answers but WhatsApp is not linked) or `unreachable` (nothing answers on the published endpoint). `wa sidecar restart` brings an unreachable sidecar back, and `wa doctor` names the exact command that repairs whatever it finds.

## CLI examples

```sh
wa status                              # connection and permission status
wa chats --limit 5                     # recent chats
wa read 12345@g.us --limit 20          # read one chat by id or name
wa search "release notes"              # search message text
wa draft put 12345@g.us "On my way" --note "check before sending"
wa draft list                          # drafts waiting for your review
wa daemon status                       # hub daemon state
wa sidecar status                      # sidecar state: connected, up or unreachable
wa sidecar restart                     # bring an unreachable sidecar back
wa doctor --json                       # diagnostics for bug reports
wa doctor --repair                     # repair the sidecar, then report
wa version                             # the version baked into this binary
```

When stdout is a pipe (or when you pass `--json`), commands emit JSON: one JSON object for `status` and `draft put`, and NDJSON (one JSON object per line) for lists like `chats`, `read`, `search`, and `draft list`. `wa watch` streams live message, mention, reaction, and draft events as NDJSON until you press Ctrl-C.

## MCP setup for agents

Define an agent profile in `~/.config/wa/profiles.json` (profiles deny everything by default):

```json
{
  "assistant": {
    "read": { "chats": ["Team"], "window": "30d", "fields": ["text", "time", "sender"] },
    "draft": { "chats": ["Team"] }
  }
}
```

Restart the hub (`wa daemon stop && wa daemon start`), mint a token, and point your MCP client at `wa mcp`:

```sh
wa token create --profile assistant
```

```json
{
  "mcpServers": {
    "wa": {
      "command": "wa",
      "args": ["mcp", "--profile", "assistant"]
    }
  }
}
```

The server exposes `wa_status`, `wa_chats`, `wa_read`, `wa_search`, `wa_draft_put`, `wa_draft_list`, and `wa_draft_discard`. Chat ids and phone numbers are aliased for agents, and the audit log records request metadata without message bodies.

## How it fits together

```text
wa tui   wa <cmd>   wa mcp
      \      |      /
       hub API (NDJSON over a loopback endpoint, one transport token per client)
                    |
              wa-sidecar (Go, whatsmeow, embedded in the binary)
```

The hub daemon owns the session, permissions, SendGuard, and the only store. The TUI, CLI, and MCP server are thin clients of the hub. State lives in `~/.local/state/wa` (or `$XDG_STATE_HOME/wa`), with the session database at `~/Library/Application Support/wa/session.db` on macOS and `~/.local/state/wa/session.db` on Linux. Run `wa migrate --dry-run` to preview copying a legacy `whatsapp-tui` session.

## Account safety

`wa` uses an unofficial WhatsApp client, so ban risk cannot be removed. Sending is read-only for two days after pairing (`WA_WARMUP_DAYS`), requires `WA_SIDECAR_ALLOW_SEND=1` on the sidecar, and passes through SendGuard spacing, jitter, per-minute caps, quiet hours, and an optional allowlist. `wa` never re-pairs automatically. Unlink and re-pair manually if WhatsApp logs the device out.

## Documentation

- [CHANGELOG.md](CHANGELOG.md): what shipped in v0.1.0 and known limits
- [docs/INSTALL.md](docs/INSTALL.md): installers, manual checksum verification, WSL2, upgrades, and source builds
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): hub, sidecar, and state layout
- [docs/PROTOCOL.md](docs/PROTOCOL.md): hub protocol
- [docs/SIDECAR.md](docs/SIDECAR.md): sidecar protocol
- [docs/TRANSPORT.md](docs/TRANSPORT.md): the loopback transport, the endpoint file and the token
- [docs/I18N.md](docs/I18N.md): TUI locales
- [docs/PREVIEW.md](docs/PREVIEW.md): fixture-only browser preview of the TUI
- [docs/RELEASE.md](docs/RELEASE.md): how releases are built and published

## Development

```sh
cd hub && pnpm install --frozen-lockfile && pnpm test
cd ../sidecar && go test -count=1 ./... && go vet ./...
cd .. && node scripts/scriptc-gate.mjs
scripts/build.sh
bash scripts/native-smoke.sh ./dist/wa
```

Tests use temporary state directories and fake hubs and sidecars. They never touch your default `wa` state or a live WhatsApp session.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE), which includes attribution for `whatsapp-tui` (Copyright (c) 2026 Srindot).
