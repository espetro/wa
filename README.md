# wa

WhatsApp from the terminal. One native binary holds a TUI for you, a CLI and an MCP server for agents, and a Go sidecar that speaks to WhatsApp.

## Install

```
wa pair --phone +15550000001   # one-time: link with an 8-character pair code
# or: wa pair --qr             # link by scanning a terminal QR code
wa tui                         # the interface (starts the hub if it is not running)
wa chats --limit 5             # NDJSON when piped
wa daemon status
```

Download a release binary, or build it yourself with `scripts/build.sh`. See `docs/INSTALL.md` for the platform matrix, checksums, and the WSL story for Windows.

## Commands

- `wa tui`: three-pane TUI, mouse and trackpad friendly, vim-like modes, `?` for help.
- `wa status | chats | read | search | watch`: read-only commands, NDJSON when piped.
- `wa draft put|list|discard`: agents write drafts, you approve them in the TUI.
- `wa send`: human profile only, goes through SendGuard.
- `wa mcp`: MCP server over stdio, read and draft tools only, never send.
- `wa daemon run|start|stop|status`: the hub that owns the WhatsApp session.
- `wa sidecar status|start|stop`: the embedded WhatsApp backend.
- `wa pair`, `wa doctor [--bundle dir]`, `wa import nchat`, `wa migrate`.

## How it fits together

```
wa tui   wa <cmd>   wa mcp
      \      |      /
       hub API (NDJSON over a unix socket, 0600, one token per client)
                    |
              wa-sidecar (Go, whatsmeow, embedded in the binary)
```

The hub owns the session and the only store. Every surface is a client of it, so there is no logic in the CLI or the TUI that the hub does not also enforce.

The Go sidecar is embedded in the `wa` binary as a gzip payload. On first use it is extracted to `$XDG_STATE_HOME/wa/bin/<sha16>/wa-sidecar` (the first 16 hex characters of its SHA-256), verified against the checksum baked into the binary, and spawned on wa's own socket.

## Where things live

| What | macOS | Linux / XDG |
|---|---|---|
| Session (`session.db`) | `~/Library/Application Support/wa/session.db` | `$XDG_STATE_HOME/wa/session.db` (default `~/.local/state/wa/session.db`) |
| Metadata DB | `session.db_meta.db` next to the session | `session.db_meta.db` next to the session |
| Hub socket | `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock` | `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock` |
| Sidecar socket | `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `$TMPDIR/wa-<uid>/sidecar.sock` | `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `$TMPDIR/wa-<uid>/sidecar.sock` |
| Profiles | `$XDG_CONFIG_HOME/wa/profiles.json` (default `~/.config/wa/profiles.json`) | `$XDG_CONFIG_HOME/wa/profiles.json` (default `~/.config/wa/profiles.json`) |
| State dir (tokens, audit, backups, extracted sidecar) | `$XDG_STATE_HOME/wa`, else `~/.local/state/wa` | `$XDG_STATE_HOME/wa`, else `~/.local/state/wa` |

`WA_SOCKET`, `WA_SIDECAR_SOCKET`, `WA_SESSION_DB`, and `WA_SIDECAR_BIN` override the paths. `wa migrate` copies a legacy whatsapp-tui session into wa's own directory, but only when you ask it to.

## Permissions for agents

Agents get a token bound to a profile (`wa token create --profile <name>`), defined in `$XDG_CONFIG_HOME/wa/profiles.json`: chat globs, time window, fields. Deny by default.

Only the built-in `human` profile can send or approve drafts. Chat ids and phone numbers are aliased for agents, and the audit log never holds message bodies. Run agents under an OS sandbox with only the hub socket reachable.

## Safety against account blocks

- Pair code first, pinned Chrome/macOS identity, never auto re-pair.
- Two-day read-only warmup after linking (`WA_WARMUP_DAYS`).
- SendGuard: spacing plus jitter, per-minute cap, quiet hours, allowlist (`WA_MIN_INTERVAL_S`, `WA_JITTER_S`, `WA_MAX_PER_MINUTE`, `WA_QUIET_HOURS`, `WA_ALLOWLIST_FILE`).
- The sidecar refuses to send unless `WA_SIDECAR_ALLOW_SEND=1`, and rate limits to 20 sends a minute.
- Unofficial clients always carry some ban risk.

## Development

```
cd hub && pnpm install --frozen-lockfile && node --test test/
cd sidecar && go test ./... && go vet ./...
node scripts/scriptc-gate.mjs
scripts/build.sh            # dist/wa with the sidecar embedded
bash scripts/native-smoke.sh ./dist/wa
```

Every test and smoke command runs against a temporary `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, and socket path, so nothing touches a live session. `scripts/build.sh` and `scripts/scriptc-gate.mjs` generate `hub/src/sidecar/payload.ts` with Node (no Python needed).

## License

MIT. See `LICENSE` and `NOTICE` (includes attribution for `whatsapp-tui`, Copyright (c) 2026 Srindot).

## Documentation

- `docs/INSTALL.md`: install paths, checksums, Windows under WSL.
- `docs/ARCHITECTURE.md`: how the pieces fit, and why.
- `docs/PROTOCOL.md`: the hub API.
- `docs/SIDECAR.md`: the sidecar API.
- `docs/I18N.md`: the TUI translations.
- `docs/PREVIEW.md`: the browser rig for looking at the TUI.
- `docs/RELEASE.md`: how a release is cut.
