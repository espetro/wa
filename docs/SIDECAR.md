# Sidecar API: wa's whatsmeow backend

What `hub/src/adapters/wa-sidecar.ts` relies on. The implementation is in `sidecar/internal/sidecar/`. All names below are placeholders; real chat content never appears here.

## Transport

- Loopback TCP, newline-delimited JSON both ways, one request per line, responses in order.
- Endpoint: the sidecar binds `127.0.0.1` on a free port and publishes it in a file: `$WA_SIDECAR_ADDR`, else `<state dir>/sidecar.addr` (`WA_SIDECAR_SOCKET` is read as a legacy alias).
- The file holds `host=`, `port=` and `token=`, is written 0600 inside a 0700 directory, and is renamed into place. Every connection presents the transport token as its first line (`token <the token>`) and the sidecar answers `ok` or `denied` before the framing starts.
- Requests on one connection are answered in order; keep the connection open for many requests.
- After `subscribe`, events arrive on the same connection as lines **without** an `id`.

## Envelope

```json
-> {"id": 1, "method": "chats", "params": {"limit": 20}}
<- {"id": 1, "result": [...]}         or    {"id": 1, "error": "messages needs \"chat\""}
```

`error` is a plain string message, not a structured object. `id` is echoed back; ids are per-connection and client-chosen. Id-less lines are events (only after `subscribe`).

## Methods the adapter uses

| Method | Params | Result |
|---|---|---|
| `status` | none | `{"connected": bool, "send_allowed": bool, "logged_out": bool, "paired": bool, "version": string}` |
| `health` | none | `{"health": Health, "send_allowed": bool}`, see below; optional: against a sidecar without it the adapter falls back to `status` |
| `chats` | `limit` (optional int) | `[Chat]`, pinned first then newest |
| `messages` | `chat` (required); `limit` (default 50, max 1000); `before` (unix seconds, older pages) | `[Message]`, oldest first |
| `search` | `query` (required); `chat` (optional, one chat only); `limit` (optional) | `[Message]` with every word, newest first |
| `send` | `chat`, `text` | `{"id": string, "timestamp": number}` |
| `reply` | `chat`, `text`, `reply_to` (required) | `{"id": string, "timestamp": number}` |
| `mark_read` | `chat` | `"ok"` |
| `mark_unread` | `chat` | `"ok"` |
| `pin_chat` | `chat` (required); `pinned` (bool, default true) | `{"ok": true, "chat": "<jid>", "pinned": bool}` |
| `delete_for_me` | `chat` (required); `ids` (or `id`) | `{"ok": true, "mode": "me", "deleted": ["<id>"], "failed": [{"id","error"}]}` |
| `delete_for_everyone` | `chat` (required); `ids` (or `id`) | same shape, `"mode": "everyone"` |
| `refresh` | `chats` (default 10, max 50); `messages_per_chat` (default 10, max 50); `wait` (default true) | `{"state": ...}` |
| `backfill` | `chat` (required); `count` (default 50, max 100); `wait` (default true) | `{"state": ...}` |
| `subscribe` | `events` (optional list; `message`, `mention`, `reaction` when omitted — also `chats`, `messages_deleted`, `connection`, …) | `"subscribed"`, then event lines |

Notes:

- `send` and `reply` are gated by the send permission (the resolved device mode; `r` is the default, so the sidecar is read-only until the config says `rw`) and a 20/minute rate limit. `WA_SIDECAR_ALLOW_SEND=1` turns the permission on explicitly, `=0` turns it off. The adapter maps `send_allowed` to the `send` and `reply` capabilities; `markRead` is always available. The sidecar protocol has no `schedule` method, so no schedule capability is exposed.
- `pin_chat`, `delete_for_me` and `delete_for_everyone` require a live WhatsApp connection; there is no meaningful offline form of them. Pinning goes through `appstate.BuildPin` and deletes go through app-state patches (for me) or per-message revokes (for everyone), so the pin limit and the delete-for-everyone time window stay WhatsApp's rules: a rejection comes back as an error, never as a silent local change. `delete_for_everyone` results are per message: `deleted` lists the ids WhatsApp accepted, `failed` lists the rest with a reason.
- `refresh` asks the primary phone for the newest messages of the recent conversations (`RECENT_CONVERSATIONS_ON_DEMAND_REQUEST`); `backfill` asks it for older messages in one chat, anchored on the oldest stored message and paging backwards. Both are single-flight per request/chat with short cooldowns after unanswered requests. `state` is `requested` (fire-and-forget or still waiting), `answered` (the phone replied; `conversations`/`messages`/`has_more` say what arrived), `timeout` (the phone never answered), `offline` (WhatsApp is not connected), `cooldown` (too soon after the last request) or `in_flight` (another request is already waiting). The answer arrives asynchronously through the normal history-sync path, so content shows up in `messages`/`chats` reads.
- `messages.before` is unix **seconds** (the oldest `time` seen), not a message id. The port's `before?: string` is parsed with `Number()`; a non-numeric value is dropped rather than sent.
- Paging: call `messages` with no `before`, then again with `before` = oldest `time` returned.
- `pair` is a subcommand of the binary (`wa-sidecar pair`), not a protocol method.
- `linked` is a subcommand of the binary (`wa-sidecar linked --session-db <path>`). It reads the session store and reports whether it holds a linked device. It never talks to WhatsApp, so it is safe to run right after a pairing. `wa pair` uses it to confirm the link instead of trusting the exit code of the pair process.

## The endpoint file

The sidecar owns its endpoint file. It publishes it when it starts and removes it when it stops, and it publishes a new port every time it restarts. Clients read the file again on every connect, so they follow the sidecar to the new port.

The endpoint file goes with the listener: when the sidecar closes, the file is removed, and a client that reads it then finds a dead port. The hub removes a stale endpoint file of a sidecar that is gone and publishes its own.

## Shapes

Chat:

```json
{"chat": "<jid>", "name": "<display name>", "group": true,
 "unread": 2, "mentioned": false, "pinned": false, "archived": false,
 "last_time": 1700000000, "preview": "<last message preview>"}
```

Message:

```json
{"id": "3EB0…", "chat": "<jid>", "chat_name": "<name>",
 "sender": "<jid or \"\" for you>", "sender_name": "<name or \"You\">",
 "from_me": false, "time": 1700000100, "text": "<body>",
 "media": "image|video|gif|sticker|audio|document (omitted when none)",
 "reply_to": "<message id, omitted when none>", "revoked": false}
```

- Times are unix seconds. Chats/senders are JIDs (`@s.whatsapp.net`, `@g.us`, `@lid`).
- `text` for media/special messages starts with a tag (`[IMAGE]`, `[VOICE NOTE] 12s`, `[DOCUMENT] name`, …); the adapter's `hasMedia` comes from the `media` field only.
- `revoked` is true when the message was deleted for everyone; it stays in the store as a tombstone so clients can render "message deleted" instead of the original body.
- Per-message `forwarded`, `edited`, `deleted`, `mentions`, and `reactions` are stored in the metadata DB but not sent on the wire; `NetMessage` has no fields for them.

## Events

After `subscribe` ack, each event is one id-less line:

```json
{"event": "message",  "message": {…Message…}}
{"event": "mention",  "message": {…Message…}}
{"event": "reaction", "reaction": {"chat": "<jid>", "chat_name": "<name>",
  "message_id": "3EB0…", "sender": "<jid or \"\">", "sender_name": "<name>",
  "emoji": "👍", "from_me": false}}
{"event": "messages_deleted", "messages": {"chat": "<jid>", "ids": ["<id>", ...],
  "mode": "me|everyone"}}
```

- `message`: every incoming message **including your own** (`from_me` true; also messages sent from your phone).
- `mention`: a message that @mentions you; also delivered as a `message`.
- `reaction`: `emoji` empty means the reaction was taken back; own reactions have `sender: ""`, `from_me: true`.
- `messages_deleted`: a batch of stored messages changed. `mode: "me"` means the rows were removed locally; `mode: "everyone"` means they remain as tombstones (`revoked: true` on the `Message` shape). It also fires for deletions that arrive from WhatsApp itself (revocations and app-state deletes).
- Events cover only what happens while the app runs; history sync after being offline produces no events. Use `messages` to catch up.

## Adapter behavior on top

- One shared connection for all request methods (lazy connect, reconnects on next call after a drop; in-flight requests are rejected).
- `events()` uses a **dedicated** connection that sends `subscribe` and reconnects with backoff (1s doubling to 30s, jittered) on drop or subscribe failure. It yields `{type:"connection",connected:false}` on drop and `{type:"connection",connected:true}` after each successful (re)subscribe.
- Every request times out after 15s by default (`timeoutMs` option).
- `send(chat, text, {replyTo})` maps to `reply` when `replyTo` is set, else `send`.
- `markRead(chat, read)` maps to `mark_read` / `mark_unread`.

## Health

Added in whatsapp-tui branch `agent/sidecar-status` (`internal/messages/health.go`, method `health`, documented in its `docs/API.md`). `WaSidecar.health()` parses it into `NetHealth` (`hub/src/health.ts`); `status` is unchanged and still used for capabilities.

What whatsmeow exposes, and what it does not:

- Exposed: `Connected`, `Disconnected` (no reason), `LoggedOut` (with reason code), `StreamReplaced`, `ClientOutdated`, `TemporaryBan`, `ConnectFailure`, `StreamError`, `KeepAliveTimeout`/`KeepAliveRestored`, `OfflineSyncPreview` (pending counts) and `OfflineSyncCompleted`, `HistorySync` chunks with a `Progress` percentage, `Store.ID` (session exists) and `Store.PushName`.
- Not exposed: an end-of-history-sync event, a reason on `Disconnected`, the next reconnect time (the sidecar owns the backoff loop, so it records it), and whether the phone itself is online. `syncing` therefore ends when offline sync completes, or history reaches 100%, or no chunk arrived for 90 s.

## Restarting and upgrading the sidecar

`wa sidecar restart` is the supported way to restart the embedded WhatsApp sidecar or switch it to a new build. It is a CLI command for a human; the MCP server stays read-only and has no restart tool. Agents advise the human to run it and can parse `--json` output to report what happened.

### Commands

- `wa sidecar status [--json]`: the matching process(es), the endpoint and whether it answers, the binary's sha256, and the health state. Read-only.
- `wa sidecar restart [--binary <path>] [--dry-run] [--force] [--verify-timeout <s>] [--stop-timeout <s>] [--json]`
  - no flags: stop the running sidecar, start the same binary, verify.
  - `--binary <path>`: upgrade. The new build is installed over the path of the running binary (old one backed up first), then started.
  - `--dry-run`: print the exact plan and change nothing.
  - `--force`: when several sidecar processes match, stop all of them and start one. Without it the command refuses.
  - `--verify-timeout` (default 60) and `--stop-timeout` (default 15) are seconds.
- Exit codes: 0 ok, 1 the handoff ran and failed (see `rollback`), 2 refused by a guard rail or bad usage.
- Environment: `WA_SIDECAR_ADDR` (the endpoint file, as for the adapter; `WA_SIDECAR_SOCKET` is a legacy alias), `WA_SIDECAR_BIN` (binary to start when nothing is running), `WA_SIDECAR_PROCESS_NAME` (default `wa-sidecar`, used for discovery; tests use it to stay away from a real sidecar).

### Why sequenced, not overlapped

wa hands its sidecar off by starting the new process before stopping the old one, because its state is safe to share. The sidecar's is not: two sidecars cannot use the same whatsmeow sqlite session store, and WhatsApp allows one companion stream per linked device, so a second instance would either corrupt the store or evict the first with `stream_replaced`. The handoff is therefore stop old, install, start new, verify. The session persists on disk, so the downtime is the reconnect, normally a few seconds. Messages that arrive in that gap are caught up by WhatsApp offline sync (no events are emitted for it; use `read`).

### The steps

1. Discover. Take the process table (`ps`), keep processes whose argv0 (or script, behind an interpreter such as node) has the sidecar's basename and that carry the `serve` subcommand. A `grep` or an editor that merely mentions the name does not match. A match is *ours* only when it serves our endpoint file (`--addr-file <path>`) or the pid file we wrote names it.
2. Guard rails. A match that is not ours (another installation, another endpoint) is reported, never signalled. More than one of our matches: refuse unless `--force`. A live endpoint but no matching process: refuse, since starting a second sidecar next to something unidentified is exactly what must not happen. A missing or non-executable `--binary`, an unwritable install directory, or another restart already running (lock file in the state dir) also refuse before anything is stopped.
3. Back up the installed binary to `<state>/sidecar-backups/` (upgrade only; the last 5 are kept).
4. Stop with SIGTERM. Before every signal the process table is re-read and the pid must still carry the exact command line seen at discovery, so a recycled pid is never signalled. After `--stop-timeout`, SIGKILL (reported as `escalated`).
5. Install (upgrade only): copy beside the target, then atomic rename. The target gets a new inode; a binary is never overwritten in place (macOS kills a process whose signed binary is rewritten under it).
6. Start `<binary> serve --addr-file <file> --session-db <db>` detached, stdout and stderr appended to `<state>/sidecar.log`, pid recorded in `<state>/sidecar.pid`. This is separate from the sidecar's own `server.log`, which it keeps writing as before. A sidecar that was running in a terminal is now detached from it.
7. Verify by polling `health` until the state is `ready` or `syncing`. `error` and `logged_out` fail immediately, `connecting` and `reconnecting` are waited out until the timeout, a dead process fails at once. A sidecar that predates `health` is checked through `status` (connected) and the result is marked `degraded`.
8. On failure of an upgrade: stop the new process, restore the backup over the target (again by atomic rename), start and verify the previous binary, and report `rollback.ok`. A restart of the same binary has nothing to roll back to and only reports.

It never pairs, never logs out, and never reads or writes `session.db` or any session state. The state dir holds only the log, pidfile, lock and binary backups.

### JSON result

`wa --json sidecar restart` prints one object: `ok`, `action` (`restart`, `upgrade`, `start`, `refused`), `dryRun`, `steps`, `old` and `new` (`pid`, `binary`, `fingerprint` with path, ino, size, mtimeMs, sha256), `installed`, `backup`, `stop` (`signal`, `escalated`, `ms`), `verification` (`ok`, `degraded`, `state`, `source`, `waitedMs`, `reason`), `rollback` (`attempted`, `ok`, `reason`, `restoredFrom`, `verification`), `logFile`, `error`, `hint`.

### Failure modes

- New build crashes on start or reports `error`: verification fails fast, rollback restores the previous binary. If rollback also fails to verify, `rollback.ok` is false and the hint names the backup path; the sidecar may be down, so check `wa sidecar status` and the log.
- WhatsApp rejects the session (`logged_out`, `client_outdated`, a ban): the restart reports it and, for an upgrade, rolls back, which will not fix a server-side cause. Pair again only through `wa pair`, never from here.
- `stream_replaced` after a restart: something else is using the session; stop it.
- A sidecar of another installation (same name, different endpoint) is not ours: the command refuses and names it instead of stopping it. Use `--force` only when you mean to stop it too.
- A binary path containing spaces is not recognized by discovery (the process table flattens argv).

### Operator workflow: upgrading the sidecar

1. Build the new whatsapp-tui to a scratch path.
2. `wa sidecar restart --binary /path/to/new --dry-run` and read the plan.
3. `wa sidecar restart --binary /path/to/new`. Confirm `verification.ok` and `rollback.attempted: false`; `degraded: true` means the new build still has no `health`.
4. `wa status` for the full health picture. The old build stays in `<state>/sidecar-backups/` for a manual revert (`wa sidecar restart --binary <backup>`).
