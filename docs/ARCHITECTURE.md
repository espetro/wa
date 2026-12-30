# Architecture

## The shape

One binary, one daemon, one session.

```
wa tui        wa <cmd>        wa mcp
   \             |             /
    \            |            /
     hub API (NDJSON over a loopback endpoint, one transport token per client)
                   |
             wa-sidecar (Go, whatsmeow)
                   |
              WhatsApp
```

The hub owns the session and the only store. The TUI, the CLI, and the MCP server are clients of it and hold no state of their own. That is what makes the agent permission model enforceable: a capability check lives in one place, and an agent cannot reach around it by talking to a different surface.

## Why a Go sidecar

WhatsApp's protocol is implemented in Go by `whatsmeow`, and it is the most battle-tested unofficial client available. Rewriting it in TypeScript would mean re-implementing the protocol, and the libraries that do (Baileys) are exactly the ones with the ban stories.

So the sidecar keeps `whatsmeow` and speaks NDJSON over a loopback TCP endpoint. The sidecar is a dumb port: it stores what it receives, answers queries, and reports events. All policy, permissions, and formatting live in TypeScript.

## The transport

Every platform speaks the same transport: loopback TCP. There is no unix socket and no socket path.

The daemon binds `127.0.0.1` on a port the operating system picks, and publishes the endpoint in a file. The file is the only source of truth for where the daemon listens: a client reads it, dials the port and presents the transport token.

```
host=127.0.0.1
port=5123
token=<64 hex characters>
```

A TCP port has no mode to protect it, so the token is the access control. Every connection presents it as its first line (`token <the token>`) before any protocol, and the server answers `ok` when it was accepted and `denied` when it was not. The comparison is constant time. The endpoint file holds the token, so it is written `0600` inside a `0700` directory, and it is renamed into place so a client never reads half an endpoint.

The hub's own NDJSON requests carry a second token, the per-profile token the daemon checks against its token store. The transport token opens the connection; the profile token says who is speaking.

See [docs/TRANSPORT.md](docs/TRANSPORT.md) for the whole contract.

## The sidecar is embedded

The sidecar is compiled with `CGO_ENABLED=0` (a pure-Go SQLite driver), then gzipped and base64-encoded into a generated TypeScript module (`scripts/embed-sidecar.mjs`). At runtime the binary verifies the payload against a SHA-256 baked into it, extracts it once per machine to the shared cache dir (`$XDG_CACHE_HOME/wa/sidecar/<sha16>/wa-sidecar`, `~/Library/Caches/wa/sidecar/<sha16>/wa-sidecar` on macOS, `%LOCALAPPDATA%\wa\cache\sidecar\<sha16>\wa-sidecar.exe` on Windows; `<sha16>` is the first 16 hex characters of the SHA-256) with mode 0700, and spawns it on wa's own endpoint. Because the cache is per machine and not per profile, every wa profile shares the one extraction.

The result is one file to download and one file to install. The checksum check means a corrupted extraction fails loudly instead of running something unexpected.

## Paths

wa owns its state. It never reads another tool's directories unless you ask it to.

| What | Where |
|---|---|
| Session | `~/Library/Application Support/wa/session.db` on macOS, else `$XDG_STATE_HOME/wa/session.db` (default `~/.local/state/wa/session.db`) |
| Metadata | `session.db_meta.db` next to the session |
| Hub endpoint | `$WA_HUB_ADDR`, else `$XDG_STATE_HOME/wa/hub.addr` (default `~/.local/state/wa/hub.addr`); `%LOCALAPPDATA%\wa\hub.addr` on Windows |
| Sidecar endpoint | `$WA_SIDECAR_ADDR`, else `$XDG_STATE_HOME/wa/sidecar.addr` (default `~/.local/state/wa/sidecar.addr`); `%LOCALAPPDATA%\wa\sidecar.addr` on Windows |
| Profiles | `$XDG_CONFIG_HOME/wa/profiles.json`, else `~/.config/wa/profiles.json` |
| Audit log | `$XDG_STATE_HOME/wa/audit.jsonl`, else `~/.local/state/wa/audit.jsonl` |
| Extracted sidecar | `$XDG_CACHE_HOME/wa/sidecar/<sha16>/wa-sidecar`, `~/Library/Caches/wa/sidecar/<sha16>/wa-sidecar` on macOS, `%LOCALAPPDATA%\wa\cache\sidecar\<sha16>\wa-sidecar.exe` on Windows |
| Sidecar pid | `$XDG_STATE_HOME/wa/sidecar.pid`, else `~/.local/state/wa/sidecar.pid` |

The session database holds the device keys. It is created 0600 inside a 0700 directory, and the SQLite siblings (`-wal`, `-shm`) are private too, because the umask is what keeps them private while SQLite creates them.

`WA_HUB_ADDR`, `WA_SIDECAR_ADDR`, `WA_SESSION_DB`, and `WA_SIDECAR_BIN` override the defaults. `WA_SOCKET` and `WA_SIDECAR_SOCKET` are still read as aliases for the two endpoint paths: the names are left over from the unix socket days, and the value names an endpoint file. `wa migrate` copies a legacy whatsapp-tui session into wa's directory on request, and refuses to overwrite an existing one without `--force`.

On Windows the layout is different: the state lives in `%LOCALAPPDATA%\wa`, the config in `%APPDATA%\wa`, and the hub serves the same loopback TCP endpoint it serves everywhere else. See [WINDOWS.md](WINDOWS.md).

## Endpoint ownership

Two rules, both enforced in code:

1. If a published sidecar endpoint already answers, the hub attaches to it and leaves it alone.
2. The hub only stops a sidecar it spawned itself.

`wa sidecar start` will not kill a sidecar it did not start either. This keeps a separately managed sidecar usable and stops two `wa` processes from fighting over one endpoint.

The sidecar that wa spawns is recorded in `sidecar.pid` in the state directory. The pid alone is not proof: `wa sidecar stop` and `wa sidecar restart` check that the process is a `wa-sidecar serve` on our endpoint before they signal it. A pid that was recycled, or a sidecar of another installation, is reported with the command to stop it by hand and is never signalled.

## The endpoint is a file, and the file can go

The endpoint lives in the state directory, next to the rest of wa's state, not in the per-user temporary directory the operating system purges.

Every client reads the endpoint file again on every connect, because the daemon publishes a new port when it restarts. A stale endpoint file of a dead daemon is removed and replaced; a published endpoint that still answers is refused, the same way a live unix socket was refused.

`wa status` and the MCP `wa_status` tool report the sidecar as `connected`, `up` (the sidecar answers but WhatsApp is not linked) or `unreachable` (nothing answers), with the reason and the command that repairs it. `wa doctor` does the same per check, and every WARN and FAIL line ends with the command that fixes it. The endpoint states it names are `missing`, `unreadable`, `published`, `refused` and `alive`, and each one has its own repair command. See [docs/TRANSPORT.md](docs/TRANSPORT.md).

## Agent permissions

Layers, outermost first:

1. An OS sandbox around the agent process, so it can reach the hub endpoint but not `session.db`.
2. The transport token on the endpoint itself: every connection has to present it, and the endpoint file that holds it is 0600 inside a 0700 directory.
3. A capability profile per token, deny by default. Profiles live in `$XDG_CONFIG_HOME/wa/profiles.json` and define chat globs, a time window, and which fields are readable.
4. Redaction on the way out: chat ids and phone numbers become stable aliases for agent profiles.
5. SendGuard in front of every human send as well: spacing, jitter, a per-minute cap, and quiet hours.

`send` is not grantable to an agent token. Only the `human` profile can send or approve a draft.

## Ban resistance

- The pair code is preferred over the QR code, since typing eight characters is rarer than scanning a QR.
- The device presents as Chrome on macOS, pinned at first link and never regenerated on reconnect.
- After linking, the account is read-only for two days (`WA_WARMUP_DAYS`).
  The two days are wa's own deliberate default, not a WhatsApp rule and not
  a number WhatsApp publishes: a link that starts sending right away is
  what an unofficial client looks like when it behaves like a bot, and the
  cost is a restricted account. The window lets the link settle and lets the
  person read first. `WA_WARMUP_DAYS` changes how long it lasts, and 0
  turns it off.
- The sidecar refuses to send unless the resolved device mode is `rw` (the default mode is `r`, so the sidecar is read-only until the config says otherwise). `WA_SIDECAR_ALLOW_SEND=1` turns it on explicitly. It caps at 20 sends a minute.
- wa never auto re-pairs. When WhatsApp reports a logged-out device, the error says so and stops.

Unofficial clients violate WhatsApp's terms and the account can still be restricted. These measures lower the risk; they do not remove it.

## Drafts

WhatsApp has no server-side draft API, so drafts live in the hub and show up in whichever surface you use. An agent writes a draft with `wa draft put`, the TUI shows a badge on the chat, and you approve or edit it. Sending a draft records the text as human-authored.

## The TUI

`hub/src/tui` is a `tui` (tui-sdk) application. It is developed against Node for the inner loop and compiled with scriptc for release.

The layout is three panes that collapse to fewer on a narrow terminal. Chat ids are aliased for agent profiles. Message text is never rewritten by the hub.

Internationalization lives behind one boundary: `hub/src/tui/i18n/`. The view layer never imports a catalog, never branches on a locale, and never calls `Intl` directly. See `docs/I18N.md`.

The i18n runtime is pure TypeScript: an ICU subset (`hub/src/tui/i18n/icu.ts`) and CLDR short-month tables (`hub/src/tui/i18n/index.ts`) rather than `intl-messageformat` and `Intl.DateTimeFormat`. That avoids both the Node island `intl-messageformat` pulls in (a 97 MB `libnode` dylib) and `Intl`, which scriptc's musl runtime pack does not support. Tests check the subset against `intl-messageformat` and `Intl.DateTimeFormat` for every catalog entry and locale.

## Testing

Three layers:

- `hub/test`: the Node test suite, run against a temporary state dir and endpoint paths.
- `sidecar/internal/sidecar`: Go tests for the protocol, the store, and the endpoint-hijack refusal.
- `hub/test/adapters/e2e-sidecar.test.ts`: the real Go sidecar, the real hub, and the real CLI against seeded synthetic data. No WhatsApp network.

`scripts/native-smoke.sh` runs a command battery against a compiled binary, because a native build can differ from Node where scriptc's type claims are stricter.

## What is not here yet

- Windows: no native binary, and no named-pipe transport.
- Scheduled sends: the sidecar protocol has no `schedule` method.
- Per-message mentions, reactions, forwarded, and edited flags: the hub's message type has no fields for them, so the adapter drops them.
