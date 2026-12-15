# Sidecar API: whatsapp-tui local socket

What `hub/src/adapters/wa-sidecar.ts` relies on. Derived from `tmp/whatsapp-tui` `docs/API.md` and `internal/api/{api.go,json.go}`. All names below are placeholders; real chat content never appears here.

## Transport

- Unix socket, newline-delimited JSON both ways, one request per line, responses in order.
- Path: `$XDG_RUNTIME_DIR/whatsapp-tui-api.sock`, else `$TMPDIR/whatsapp-tui-<uid>/whatsapp-tui-api.sock` (mirrors `api.SocketPath` and `src/wa/client.py`).
- Socket is mode `0600`, owned by the user; there is no network port.
- Requests on one connection are answered in order; keep the connection open for many requests.
- After `subscribe`, events arrive on the same connection as lines **without** an `id`.

## Envelope

```json
-> {"id": 1, "method": "chats", "params": {"limit": 20}}
<- {"id": 1, "result": [...]}         or    {"id": 1, "error": "chats needs \"chat\""}
```

`error` is a plain string message, not a structured object. `id` is echoed back; ids are per-connection and client-chosen. Id-less lines are events (only after `subscribe`).

## Methods the adapter uses

| Method | Params | Result |
|---|---|---|
| `status` | none | `{"connected": bool, "send_allowed": bool}` |
| `health` | none | `{"health": Health, "send_allowed": bool}`, see below; optional: against a sidecar without it the adapter falls back to `status` |
| `chats` | `limit` (optional int) | `[Chat]`, pinned first then newest |
| `messages` | `chat` (required); `limit` (default 50, max 1000); `before` (unix seconds, older pages) | `[Message]`, oldest first |
| `search` | `query` (required); `chat` (optional, one chat only); `limit` (optional) | `[Message]` with every word, newest first |
| `send` | `chat`, `text`; `reply_to` (optional message id) | `"sent"` |
| `reply` | `chat`, `text`, `reply_to` (required) | `"sent"` |
| `mark_read` | `chat` | `"ok"` |
| `mark_unread` | `chat` | `"ok"` |
| `subscribe` | `events` (optional list of `message`, `mention`, `reaction`, `reminder`; all when omitted) | `"subscribed"`, then event lines |

Notes from `api.go`:

- `send`, `reply`, and `schedule` kind `send` are gated by `api_allow_send` in the app config (default off) and a 20/minute rate limit. The adapter maps `send_allowed` to the `send`/`reply`/`schedule` capabilities; `markRead` is always available.
- `messages.before` is unix **seconds** (the oldest `time` seen), not a message id. The port's `before?: string` is parsed with `Number()`; a non-numeric value is dropped rather than sent.
- `schedule` exists on the sidecar (`at` natural time + `kind`: `send`/`snooze`/`nudge`, result `{"id","due","when"}`) but `NetworkPort` has no schedule method yet; the capability flag reports whether it would be allowed.
- Paging: call `messages` with no `before`, then again with `before` = oldest `time` returned.

## Shapes

Chat (`internal/api/json.go` `ChatJSON`):

```json
{"chat": "<jid>", "name": "<display name>", "group": true,
 "unread": 2, "mentioned": false, "pinned": false, "archived": false,
 "last_time": 1700000000, "preview": "<last message preview>"}
```

Message (`MessageJSON`):

```json
{"id": "3EB0…", "chat": "<jid>", "chat_name": "<name>",
 "sender": "<jid or \"\" for you>", "sender_name": "<name or \"You\">",
 "from_me": false, "time": 1700000100, "text": "<body>",
 "media": "image|video|gif|sticker|audio|document (omitted when none)",
 "reply_to": "<message id, omitted when none>",
 "forwarded": false, "edited": false, "deleted": false,
 "mentions": {"<number>": "<name>"}, "reactions": [{"sender": "", "emoji": "👍"}]}
```

- Times are unix seconds. Chats/senders are JIDs (`@s.whatsapp.net`, `@g.us`, `@lid`).
- `text` for media/special messages starts with a tag (`[IMAGE]`, `[VOICE NOTE] 12s`, `[DOCUMENT] name`, …); the adapter's `hasMedia` comes from the `media` field only.
- The adapter ignores `forwarded`, `edited`, `deleted`, `mentions`, `reactions` (per-message) — `NetMessage` has no fields for them.

## Events

After `subscribe` ack, each event is one id-less line (`EventJSON`):

```json
{"event": "message",  "message": {…Message…}}
{"event": "mention",  "message": {…Message…}}
{"event": "reaction", "reaction": {"chat": "<jid>", "chat_name": "<name>",
  "message_id": "3EB0…", "sender": "<jid or \"\">", "sender_name": "<name>",
  "emoji": "👍", "from_me": false}}
{"event": "reminder", "reminder": {"chat": "<jid>", "chat_name": "<name>", "text": "…"}}
```

- `message`: every incoming message **including your own** (`from_me` true; also messages sent from your phone).
- `mention`: a message that @mentions you or @all; also delivered as a `message`.
- `reaction`: `emoji` empty means the reaction was taken back; own reactions have `sender: ""`, `from_me: true`.
- `reminder`: snoozed chat returned or a nudge fired. The adapter subscribes only to `["message","mention","reaction"]` and drops anything else (`NetEvent` has no reminder variant).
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
