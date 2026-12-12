# wa v2: TS messaging hub (WhatsApp) with TUI, CLI and MCP surfaces

Status: proposal, 2026-12-11. Not built yet.

## Decisions (2026-12-11)

- Scope: WhatsApp only. The network port stays generic, but no Telegram work (mtcute, TDLib adoption) until later.
- Sidecar: keep `whatsmeow` (Go) behind the NDJSON port.
- TUI: tui-sdk, compiled with scriptc to native from day one, developed against Node first for the inner loop (same code, `node app.ts`).
- Platforms: designed cross-platform, supported best-effort on macOS only for now.
- Distribution: not a current concern, but the plan keeps it cheap (see Distribution).
- Web-first layout: not needed. tui-sdk apps already run in a browser terminal from the same source, and `createTestApp` renders any state to text and cell styles. Layout is prototyped in the real TUI. doop is optional, only for a static light/dark palette mock.

## Findings that shape everything

- tui-sdk.dev is `vercel-labs/tui`, compiled by your own `scriptc`. It has kitty/Ghostty images, mouse, wheel, kitty keyboard protocol, a 1M-line list guide, and a built-in `agentServer` (MCP `snapshot` and `act` tools over the running UI, with `allow` per step and `agent: "secret" | "hidden"` per component).
- scriptc supports `server.listen(path)` and `http.request({ socketPath })` on macOS and Linux, so a compiled TUI can talk HTTP/NDJSON to a hub over a unix socket. Not verified: `node:sqlite` and child processes under native compile. Spike this first, because the fallback (running on Node) is fine but loses the 2 MB binary story.
- No TS client is as battle-tested as `whatsmeow` (Go). Baileys is the TS option, but it is the library the ban stories are mostly about, and your session already works. Decision: keep `whatsmeow` as a protocol sidecar behind a port, do not rewrite it.
- nchat's WhatsApp profile is a `whatsmeow` `session.db` too (`~/.config/nchat/profiles/WhatsAppMd_<num>/session.db`). Reusing nchat setup means adopting that file (copy, never share live: two processes on one session will kick each other) plus importing `app.conf`, `key.conf`, `color.conf`. Telegram in nchat is TDLib, so Telegram support there means adopting the TDLib database dir or using mtcute (TS) with a fresh login.
- The light-theme problem is a color-model bug, not a theme bug: hard-coded RGB greys. Fix with ANSI palette indexes plus the terminal default fg/bg, OSC 11 background query for light/dark detection, and `NO_COLOR`.

## Architecture: hexagonal core, vertical slices on top

One daemon (`wad`, "hub") owns all sessions and the only store. Everything else is a client of it.

```
 wa tui (tui-sdk)   wa <cmd> (NDJSON)   wa mcp    <- subcommands of ONE binary, no logic
        \             |             /
         v            v            v
        hub API (http+NDJSON over unix socket, 0600, per-client token)
                      |
   +------------------+------------------+
   | features (vertical slices, each owns its use-cases, schema, tests)
   |   chats  messages  drafts  send  search  triage  media  scheduled
   +------------------+------------------+
        ports: NetworkPort  StorePort  PolicyPort  ClockPort  AuditPort
                      |
   adapters: wa-whatsmeow (Go sidecar, NDJSON stdio)   tg-mtcute (TS)
             sqlite store (FTS5)   nchat-import   policy-engine
```

- Ports and adapters at the edges (networks, storage), feature slices in the middle. A feature is a folder: `features/drafts/{domain,usecases,api,cli,mcp,tui,tests}`. Adding "polls" or "scheduled send" touches one folder plus capability flags, not five layers.
- A normalized schema (`Chat`, `Message`, `Peer`, `Draft`, `Event`) with a per-network capability set (`canReact`, `canEdit`, `canSchedule`, `hasTopics`...). Surfaces render from capabilities, so Telegram-only features do not leak into WhatsApp UI. This is the same shape `msgd-spike` already has, so reuse its schema and policy ideas and retire the duplicate session owner (decision: hub owns sessions, `msgd` becomes a feature/adapter source or is folded in).
- Sidecar protocol: the Go side shrinks to a dumb NDJSON-over-stdio process (`wa-sidecar`: pair, connect, events out, commands in). All policy, storage and UI move to TS. This also makes the Go part replaceable later.
- Config layering: `defaults < nchat-import < ~/.config/wa/config.toml < env`. Keymaps are named actions mapped from nchat `key.conf` on import, with vim/emacs presets.

## One binary, many commands

Everything ships as a single `wa` executable (the same shape as tui-sdk's `files mcp` example), so there is one thing to install, version and sandbox:

```
wa tui                      interactive UI
wa daemon [start|stop|status]   the hub (auto-started on demand by any other command)
wa mcp [--profile reader]   MCP server over stdio, for agents
wa chats | read | search | watch   reads, NDJSON on stdout (--json default when not a tty)
wa draft put|list|discard   agent-safe writes
wa send                     human-only, goes through SendGuard
wa pair | login | logout    onboarding (pair code or QR)
wa import nchat             adopt nchat config and sessions
wa doctor                   PII-scrubbed diagnostics bundle
wa sidecar                  hidden: runs the protocol adapter the daemon supervises
```

The TUI, CLI and MCP are all subcommands that are clients of the same daemon API, with no logic of their own. The Go `whatsmeow` sidecar is the one exception that cannot be a TS subcommand; the daemon spawns it as a child from a bundled path, and `wa sidecar` is just its entry point.

## Agent permission model (defense in depth, not bulletproof)

Layers, outermost first:

1. OS sandbox for the agent process: run agents under `nono`/`sandbox-exec`/Deno-style flags so they only reach the hub socket, not `session.db` or the store. This is the layer that stops a rogue agent reading the session.
2. Hub socket: unix socket in a `0700` dir, one token per client, tokens bound to a profile.
3. Capability profile per token, Deno-style and deny by default:
   ```toml
   [profile.reader]
   read.chats = ["family-*", "work-*"]   # globs on chat id/name
   read.window = "30d"
   read.fields = ["text", "time", "sender"]   # no media, no phone numbers
   draft = false
   send = false

   [profile.drafter]
   extends = "reader"
   draft.chats = ["family-*"]
   ```
   `send` is never grantable to an agent token. Sending is only possible from the TUI or after a human approval event.
4. Config integrity: profiles live in a file the agent sandbox mounts read-only, and the hub pins its hash; changing a profile from outside the TUI requires an approval in the TUI. A rogue agent that can write the file still cannot widen its own access silently.
5. Redaction on the way out: phone numbers and JIDs mapped to stable aliases for agents unless the profile allows raw ids.
6. SendGuard stays as the last gate for human sends too (spacing, jitter, per-minute cap, quiet hours), because the ban risk is the account's, not the agent's.
7. tui-sdk `agentServer` must stay off by default or restricted: it would let an agent drive the real UI and press send. If enabled, use `allow` to deny the composer and send actions, and tag message components `agent: "hidden"`.

Debugging without PII: structured logs with hashed chat ids and lengths instead of bodies, a `wa doctor` bundle that scrubs ids, an audit log of metadata only (who, which profile, which chat alias, action, size), optional `WA_TRACE=protocol` writing to a file that is never included in doctor output.

## Drafts the human approves

WhatsApp has no server-side draft API; web UI drafts are client-local. So drafts live in the hub store and show in whichever surface you use.

- `draft.put(chat, text, {replyTo?, agent, note?})` creates or replaces the single pending draft for that chat and agent. Never sends. Revisions are kept.
- TUI: a chat with a pending agent draft shows a badge in the list and the draft in the composer, styled as "from <agent>" with a diff against anything you were typing. `Enter` sends (through SendGuard), `e` edits, `x` discards. Sent text is recorded as human-authored.
- Drafts expire (default 24h) and are invalidated if a new incoming message arrives, with a hint ("new message since this draft").
- Agent events: `draft.approved`, `draft.edited`, `draft.discarded`, so an agent can learn from your edits.
- whatsapp-tui already has local per-chat drafts and `:later`; port that behaviour rather than inventing a new model.

Features to add progressively, in order of value over risk: drafts, triage (`e`/`U`/`J` already exist), unified search (FTS5), scheduled send, summaries as read-only agent output, reminders ("follow up if no reply in 3d"), media preview, reactions, forward. Anything that initiates contact with new numbers stays human-only.

## Onboarding and ban resistance

- One-time wizard: pair code preferred (works when QR is awkward), QR as fallback, with a visible progress view for the post-link history sync (the 1+ minute "Logging in…" you saw is initial sync; show stages and counts instead of a static spinner).
- Fingerprint: present as Chrome on macOS (`DeviceProps` Os, `PlatformType`), a stable per-install identity, never regenerated on reconnect. Pick the identity once and persist it next to the session.
- Session hygiene: back up `session.db` after a successful link (encrypted, Keychain-held key), single owner process, exponential backoff on reconnect, never auto re-pair in a loop, stop and surface a clear error on `logged out` or ban signals.
- Behaviour that reads as human: read-only warmup for the first days after linking, send caps and jitter (already built), no bulk or new-contact outreach, send typing/presence only when a human is actually composing, no parallel sessions for the same number.
- Extracting identity from web.whatsapp.com: not recommended. The web session is a linked device with its own keys in the browser; copying them gives two processes impersonating one device, which is more detectable than a second honest companion. The sound variant is linking as a normal additional companion and keeping it stable.
- Honest limit: any unofficial client violates WhatsApp terms and the account can still be restricted. Mitigation lowers risk, it does not remove it. Consider a secondary number for experiments.

## TUI/UX patterns to adopt (from memory, not freshly verified)

The web search tool returned unusable results, so this list is from my knowledge up to mid 2026 and the apps' own docs, not a current survey. Worth a short verification pass.

- Command palette (`ctrl-k`) plus a persistent which-key hint bar, so shortcuts are discoverable instead of memorized (lazygit, helix, k9s).
- Mouse and trackpad first-class next to vim keys, which you already like in whatsapp-tui.
- Triage inbox model: unread queue, `e` done, `J` next unread (aerc, Superhuman style).
- Fuzzy chat switcher and filter (television, fzf-style), with recency plus pin boosting.
- Responsive layout: 1, 2 or 3 panes by width; inline image previews via kitty graphics with a text fallback.
- ANSI-palette theming, light/dark auto-detect, `NO_COLOR`, high-contrast preset.
- Optimistic send with explicit pending/failed states; SendGuard delays shown as "queued, sends in 6s, cancel".
- Testability: tui-sdk `createTestApp` gives text snapshots, so UX regressions are testable without a terminal.

## Plan

1. Spike: DONE (2026-12-12), see `spike/REPORT.md`. A scriptc-compiled tui-sdk app lists live chats over the raw NDJSON socket (`node:net`), 1.77 MB, ~10 ms start. Compile with `scriptc coverage app.ts` and `scriptc build app.ts` (the `tui` CLI has no check/build). Kitty runtime rendering and `subscribe` still unverified.
2. Extract `wa-sidecar` NDJSON protocol from whatsapp-tui; write the TS hub with store, SendGuard, policy engine, profiles.
3. CLI and MCP surfaces on the hub with profiles and redaction, then sandbox recipe for agents.
4. Drafts feature slice end to end (hub, MCP, TUI badge and approve flow).
5. nchat import (`key.conf`, `color.conf`, `app.conf`, session adoption).
6. Onboarding wizard and backups, doctor, PII-safe logs.
7. Packaging pass (see Distribution).

## Distribution and cross-platform (planned, not urgent)

- Paths and OS hooks behind small interfaces from the start: config/state dirs via XDG on Linux, `~/Library` on macOS, `%APPDATA%` on Windows (never hard-code `~/.config`); secrets via a `SecretStore` port (macOS Keychain now, libsecret and Windows Credential Manager later); notifications and clipboard likewise.
- Unix socket on macOS and Linux. scriptc documents that Windows maps these to named pipes and `socketPath` fails with `ENOTSUP`, so keep the transport behind one `Transport` interface (unix socket now, named pipe or loopback with token later).
- Sidecar is cross-compiled with `GOOS`/`GOARCH` (pure-Go sqlite driver to avoid CGO) and bundled next to the `wa` binary; the daemon finds it relative to its own executable path.
- scriptc builds per target (it ships darwin, linux gnu/musl and win32 toolchains), so a release is a small matrix: `wa` plus `wa-sidecar` per OS/arch, checksums, and a Homebrew tap first.
- Sandbox recipe differs per OS (`sandbox-exec`/nono on macOS, bubblewrap/landlock on Linux); it is documented, not required.
- Only macOS arm64 is tested in CI initially. Linux is a CI smoke test (`createTestApp` plus daemon against a fake sidecar); Windows is untested.

## Open questions

- Fold `msgd-spike` into the hub, or keep it for LinkedIn only? Default: keep separate, since WhatsApp-only now.

## Status (2026-12-12)

All packages merged: hub, sidecar adapter, daemon, CLI and MCP, onboarding, nchat importer, TUI core.
`wa` is one native scriptc binary (`scriptc build hub/src/cli/main.ts -o wa`), installed at `~/.local/bin/wa`, replacing the Python shim.
Verified read-only against the live sidecar: `wa tui` renders the chat list and help overlay.
Not done: command palette, search view, inline image previews (kitty), schedule on the network port.
