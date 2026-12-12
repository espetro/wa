---
page-id: 199
---
# wa

WhatsApp from the terminal: a TUI for you, a CLI and an MCP server for agents, one hub daemon in the middle.

## Quickstart

```
wa pair            # one-time: link this machine (pair code preferred)
wa tui             # the interface (starts the hub if it is not running)
wa chats --limit 5 # NDJSON when piped
wa daemon status
```

## Commands

- `wa tui`: three-pane TUI, mouse and trackpad friendly, vim-like modes, `?` for help.
- `wa status | chats | read | search | watch`: read-only commands, NDJSON when piped.
- `wa draft put|list|discard`: agents write drafts, you approve them in the TUI.
- `wa send`: human profile only, goes through SendGuard.
- `wa mcp`: MCP server over stdio (read and draft tools only, never send).
- `wa daemon run|start|stop|status`: the hub that owns the WhatsApp session.
- `wa pair`, `wa doctor [--bundle dir]`, `wa import nchat`.

## Permissions for agents

Agents get a token bound to a profile (`wa token create --profile <name>`), defined in `$XDG_CONFIG_HOME/wa/profiles.json`: chat globs, time window, fields.
Deny by default.
Only the built-in `human` profile can send or approve drafts.
Chat ids and phone numbers are aliased for agents, and the audit log never holds message bodies.
Run agents under an OS sandbox (nono, sandbox-exec) with only the hub socket reachable.

## Safety against account blocks

- Pair code first, pinned Chrome/macOS identity, never auto re-pair.
- 2-day read-only warmup after linking (`WA_WARMUP_DAYS`).
- SendGuard: spacing plus jitter, per-minute cap, quiet hours, allowlist (`WA_MIN_INTERVAL_S`, `WA_JITTER_S`, `WA_MAX_PER_MINUTE`, `WA_QUIET_HOURS`, `WA_ALLOWLIST_FILE`).
- Unofficial clients always carry some ban risk.

## Development

```
cd hub && node --test test/
scriptc coverage src/cli/main.ts
```

See `docs/DESIGN.md`, `docs/PROTOCOL.md` and `docs/SIDECAR.md`.
