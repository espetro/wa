# Hub API (v0)

Transport: loopback TCP. The daemon binds `127.0.0.1` on a free port and publishes the endpoint in a file: `$WA_HUB_ADDR`, else `<state dir>/hub.addr` (`WA_SOCKET` is read as a legacy alias). The file holds `host=`, `port=` and `token=`, is written 0600 inside a 0700 directory, and is renamed into place. Every connection presents the transport token as its first line (`token <the token>`) and the daemon answers `ok` or `denied` before the NDJSON framing starts. See [TRANSPORT.md](TRANSPORT.md).

Framing: newline-delimited JSON.

```
-> {"id":1,"method":"chats","params":{"limit":20},"auth":"<token>"}
<- {"id":1,"result":[...]}            or {"id":1,"error":{"code":"denied","message":"..."}}
```

Every request may carry `surface` (`"tui"`, `"cli"` or `"mcp"`). The daemon resolves the interaction mode per surface, so it has to know which one the client is. A request without it is treated as `cli`.

Error codes: `denied` (profile forbids), `bad_request`, `unavailable` (sidecar down), `not_found`, `internal`.

## Auth

Every connection sends `auth` on its first request (a token). Tokens map to a profile (see `hub/src/profile.ts`). The built-in `human` profile is used by `wa tui` and `wa send`, is created at first start with a random token in `$XDG_STATE_HOME/wa/human.token` (0600), and is the only profile allowed `send` and `draft.approve`. Agent tokens come from `wa token create --profile <name>`.

## Methods

Reads (filtered through the profile: chat globs, window, fields, id aliasing):

- `status` -> `{connected, send_allowed, profile, mode, logged_out, sidecar, paired, link_state, reason, state, action}` (`state` is additive: the health state, see `health`)

`mode` is the resolved interaction mode for this client: `r` (read-only) or `rw` (read-write). `send_allowed` is `true` only when the mode is `rw` and the network can send. In `r` mode, `send` queues the message instead of sending it.

`sidecar` says which of the three states the stack is in: `connected` (the sidecar answered and WhatsApp is linked), `up` (the sidecar answered but WhatsApp is not connected) or `unreachable` (nothing answered on the published endpoint). `reason` and, for the CLI and the MCP server, `action` say what to do about it.

`link_state` is the link state of the device, decided once by the hub and shared by every surface (the doctor, the health hint, this reply and the refusal inside `wa pair`):

- `linked`: a device is linked right now.
- `was_linked`: a device was linked once and is not linked now; the link is gone.
- `never_linked`: no device was ever linked on this install.
- `unknown`: nothing could be reached, so nothing is known.

`logged_out` is the same fact as the health state `logged_out`: true when there is no linked session (`was_linked` or `never_linked`). `action` names the command that repairs it: `wa pair --force` when a device was linked once (the onboarding record is there, or the live fact says a device is linked), plain `wa pair` otherwise. The store file is not evidence of anything: every sidecar start creates it, so on a fresh install it is there and holds no device.
- `health` -> structured client health (below). Read-only, every profile.
- `chats {limit?}` -> `ChatSummary[]` (names visible, jids aliased for agent profiles)
- `sync` -> forces a resync of the account's app state against WhatsApp (pins, archives, read marks, mutes, group directory); returns `{synced, failed[]}`
- `read {chat, limit?, before?}` -> messages
- `search {query, chat?, limit?}` -> messages
- `refresh {chats?, messagesPerChat?, wait?}` -> asks the primary phone for the newest messages of recent chats; returns `{state, request_id?, conversations?, messages?, has_more?, hint?}` where `state` is `requested`, `answered`, `timeout`, `offline`, `cooldown` or `in_flight`. Metadata only, available to every profile; the phone-mediated request is rate-limited and single-flight in the sidecar.
- `backfill {chat, count?, wait?}` -> asks the phone for older messages in one chat, anchored on the oldest stored message; needs read permission on the chat and returns the same `{state, ...}` shape.
- `subscribe {events?}` -> ack, then one JSON event per line (`message`, `mention`, `reaction`, `chats`, `messages_deleted`, `draft.*`), filtered like reads. `chats` means the chat list may have changed; re-read `chats`. `messages_deleted` carries `{chat, ids, mode}` (`me` removed rows, `everyone` tombstones) and is followed by a `chats` event.

Drafts (agent-safe writes):

- `draft.put {chat, text, replyTo?, note?}` -> Draft
- `draft.list {chat?}` -> Draft[]
- `draft.discard {id}` -> Draft

Human only:

- `draft.approve {id, text?}` -> sends through SendGuard, returns the Draft
- `send {chat, text, replyTo?}` -> SendGuard, then NetworkPort.send. In `r` mode the message is queued instead of sent. In `rw` mode it is sent directly.
- `mark_read {chat, read}`
- `pin_chat {chat, pinned?}` -> pins or unpins a chat through WhatsApp app state; `pinned` defaults to true. Returns `{ok, chat, pinned}`.
- `delete_messages {chat, ids, mode}` -> `mode` is `me` (delete for me, removes local rows) or `everyone` (revoke, leaves tombstones). Returns `{ok, mode, deleted[], failed[]}`; a partial batch reports the per-message failures.

Queue (shared outbox):

- `queue.put {chat, text, replyTo?, note?, sendAfter?, label?}` -> QueueItem. Queues a message for later send. In `r` mode this is the only way a message gets out; in `rw` mode it goes directly to the wire.
- `queue.list {chat?, label?}` -> QueueItem[]. Lists pending messages, optionally filtered by chat or label.
- `queue.cancel {id}` -> QueueItem. Cancels (removes) a queued message.
- `queue.send {id}` -> sends a queued message immediately. Only an `rw` surface may do this.
- `queue.mode {}` -> `{ surface, mode }`. Returns the resolved interaction mode for this client's surface: `r` or `rw`.

Admin (human only): `token.create {profile}`, `token.revoke {id}`, `profiles.list`.

## Audit and logs

Every request writes one AuditEntry (no bodies, no raw jids) to `$XDG_STATE_HOME/wa/audit.jsonl`. Debug logs use the same redaction.

## Client health (`health`)

`status` keeps its legacy shape (plus the additive `state`), so old clients keep working. `health` is a separate method rather than a changed `status`: a client that needs the detail calls it, and `wa status`, the MCP `wa_status` tool and the TUI fall back to `status` when a hub answers `bad_request` "unknown method".

```
-> {"id":1,"method":"health","auth":"<token>"}
<- {"id":1,"result":{"v":1,"state":"reconnecting","source":"sidecar","connected":false,"logged_in":true,
    "since":1800000000,"now":1800000180,"send_allowed":true,"profile":"human",
    "link_state":"linked",
    "account":{"jid":"...","push_name":"..."},
    "last_connected":1799996400,"last_disconnect":1799999958,
    "last_error":{"message":"...","code":"connect_failed","at":1799999990,"permanent":false},
    "reconnect":{"active":true,"attempt":3,"backoff_ms":8000,"next_at":1800000006},
    "sync":{"offline_pending":0,"offline_done":true,"history_chunks":4,"history_progress":100},
    "warnings":[],"keepalive":{"errors":0},
    "hint":"...","summary":"reconnecting (attempt 3) since ...",
    "diagnostics":{"hub_endpoint":"...","sidecar_endpoint":"...","state_dir":"...","hub_log":"..."}}}
```

States (one primary state; the orthogonal facts stay in the detail fields):

- `logged_out`: no linked session: pair first (`wa pair`, or `L` in the TUI). The `hint` says which one: `wa pair --force` when a device was linked on this install before, plain `wa pair` when no device was ever linked. The link state is in `link_state`.
- `connecting`: first connect of this sidecar run.
- `reconnecting`: dropped, retrying with exponential backoff (2s up to 30s, never gives up on its own).
- `syncing`: connected, offline sync pending or history sync below 100% and recent.
- `ready`: connected and idle. `warnings: ["keepalive_timeout"]` marks a connected but unstable link.
- `error`: permanent failure (stream replaced, client outdated, temporary ban, store failure). It will not retry; `last_error.code` says which.
- `sidecar_down`: hub-only state, the hub cannot reach the sidecar endpoint. `last_error.message` has the dial error.
- `disconnected`: hub-only state for a sidecar without `health`: only `connected: false` is known (`source: "status-fallback"`, `warnings: ["sidecar_lacks_health"]`).

Every state carries a `hint` (what to do) and a `summary` (one line). `source` is `sidecar`, `status-fallback` or `hub`.

Privacy: agent profiles get the same state, errors and paths, but `account` (the linked jid and push name) is removed. `send_allowed` is true only for the human profile when the sidecar allows sends. `diagnostics` holds paths only, never content.
