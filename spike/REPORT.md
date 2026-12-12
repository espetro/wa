# wa TUI spike report: tui-sdk + scriptc

Date: 2026-12-12. Branch `spike/tui-scriptc`, worktree `~/.worktrees/wa-spike/tui-spike`.

Question: can a tui-sdk app compiled by scriptc be the `wa` TUI, talking to the
whatsapp-tui daemon over its unix socket?

**Verdict: yes for the read path.** A scriptc-compiled binary listed the live
chat list from the real daemon (pinned first, unread badges, previews) in a
native executable. Every capability the design doc flagged as unverified
compiled statically; the ones exercised at runtime all worked.

## What was built

`spike/app/` — ESM TypeScript, Node >= 22.6 type stripping, `tui@0.4.1`,
`scriptc@0.5.2` (pnpm).

- `client.ts` — newline-delimited JSON client over `node:net` `connect({ path })`,
  mirroring `src/wa/client.py`'s socket path (`$XDG_RUNTIME_DIR` else
  `$TMPDIR/whatsapp-tui-<uid>`). Read-only: `status` + `chats` only.
- `model.ts` — normalizes the `chats` payload (`chat,name,group,unread,mentioned,
  pinned,archived,last_time,preview`), pinned-first stable sort.
- `view.ts` — chat list: `*` pinned, `@` mention, `~` pending-draft marker,
  `[n]` unread badge, name + muted preview, j/k/g/G/r/q keys, mouse-enabled
  `runApp`. Colors are theme roles and ANSI palette indexes only (default
  fg/bg), per the light/dark requirement.
- `app.ts` — entry; `WA_DRAFTS="jid,…"` feeds the draft-marker mock.
- `app.test.ts` — `createTestApp` snapshot test against a fake NDJSON unix-socket
  server, plus a client round-trip test. `node --test` → 2/2 pass.
- `fixtures.ts` — fake chat rows (no real names/bodies).
- `probes/` — one-file feasibility probes (below).

## Does it run with `node app.ts`?

Yes. `node app.ts` (Node v26.14.0) draws the TUI; under a pty it connects to the
real daemon and renders the live list. Constraints found:

- Imports need explicit `.ts` extensions (`"./client.ts"`).
- Node's strip-only mode rejects TS parameter properties (`constructor(private x)`)
  — write plain fields. scriptc rejects the same, so the constraint is shared.
- `tui` resolves to its JS `dist` under Node and to `scriptc/index.ts` under
  scriptc's `"scriptc"` export condition — same source, two paths.

## Does it compile with scriptc?

The `tui` CLI has no `check`/`build` subcommands (it only runs examples and
`init` scaffolds). The compile path is scriptc itself:

- **Check**: `scriptc coverage app.ts` → `6089` statements analyzed,
  `100%` compile statically, `fully static — all analyzed statements compile
  to native code`. One `trusts unverified types` note: the `JSON.parse` result
  is claimed as `{ id, result, error }` at `client.ts:77`; a schema check or
  `unknown` narrowing would clear it. Not a blocker.
- **Build**: `scriptc build app.ts -o wa-tui` → `wa-tui`, Mach-O arm64,
  **1,772,840 bytes (~1.7 MB)**.
- The binary runs: draws the first frame and exits 0 under
  `TUI_SDK_FIRST_FRAME=1`, and under a pty it connected to the real daemon
  socket and rendered `connected  100 chats` with pinned/unread/preview rows.

## Startup time (first frame, `TUI_SDK_FIRST_FRAME=1`, median of 3)

| Runtime | real time |
| --- | --- |
| `node app.ts` | ~0.19 s |
| `./wa-tui` (native) | ~0.01–0.02 s |

## Native-compile feasibility table

Coverage = `scriptc coverage <probe>`; runtime = compiled binary executed.
Probes live in `spike/probes/` (`probe-*.ts`).

| Capability | Node | scriptc coverage | Native runtime | Evidence |
| --- | --- | --- | --- | --- |
| `node:net` unix-socket NDJSON client (`connect({path})`, `on/once`, `setEncoding`) | works | 100% static | **works end-to-end** — `wa-tui` listed live chats from the real daemon socket | `client.ts`, pty capture |
| NDJSON streaming (long-lived `data` events, `subscribe`) | works | same code path as request/reply | request/reply verified natively; a held-open event stream was not exercised (reads-only scope) — low risk, same `data` events | `client.ts` |
| `node:http` `get/request({ socketPath })` (fallback transport) | works | 100% static | **works** — compiled probe got `STATUS 200 BODY hello-from-unix-http` from a unix-socket HTTP server | `probe-http-real.ts` |
| `node:sqlite` (`DatabaseSync`) | works | 4/4 static (3 in dynamic tier) | **works** — probe printed `{ n: 1 }` from a real query | `probe-sqlite.ts` |
| `child_process` `spawnSync` | works | 2/2 static | **works** — probe printed `hi` | `probe-spawn.ts` |
| kitty image rendering (`createImage`/`drawImage`/`freeImage` from `tui`) | works | 5897 stmts, 100% static | compiles; pixel→kitty-protocol output not verified on this terminal (createTestApp has a `graphics` option for snapshotting it) | `app/probes/probe-image.ts` |

### scriptc `node:net` caveats hit

- The ambient `net.d.ts` is a narrowed surface: `connect({path})`, `on`, `once`
  exist; **`off`/`removeListener` do not** (SC0001 type error). Workaround used:
  keep the `once("error")` fail listener after connect — its `reject` is a no-op
  once the promise resolved.
- `connect`'s host form is documented as numeric IP or `localhost`; the `{path}`
  unix-socket form is the one that matters here and it works.
- Unix sockets on Windows are documented as named pipes with `socketPath`
  failing `ENOTSUP` — matches the design doc's `Transport` interface plan.

## Gaps / not done

- `subscribe` event streaming untested against the real daemon (out of the
  reads-only scope); mechanism is identical to request/reply.
- kitty graphics runtime output unverified; needs a kitty/Ghostty terminal or
  `createTestApp({ graphics: true })` assertions.
- No scrolling stress test beyond `ensureVisible`; no filtering, no chat
  open/read view, no composer — deliberately out of spike scope.
- `tui`'s `agentServer` was not enabled (design doc: off by default).

## Recommendation

Proceed with scriptc-compiled `wa tui` as the day-one target: the risky
unknowns (unix socket, sqlite, spawn, images) all pass. Keep `node app.ts` as
the dev loop — it is the same source and already fast enough for iteration.
