# Sidecar API: wa's whatsmeow backend

What `hub/src/adapters/wa-sidecar.ts` relies on. The implementation is in `sidecar/internal/sidecar/`. All names below are placeholders; real chat content never appears here.

## Transport

- Unix socket, newline-delimited JSON both ways, one request per line, responses in order.
- Path: `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `$TMPDIR/wa-<uid>/sidecar.sock` (`WA_SIDECAR_SOCKET` overrides).
- Socket is mode `0600`, owned by the user; there is no network port.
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
| `subscribe` | `events` (optional list of `message`, `mention`, `reaction`; all when omitted) | `"subscribed"`, then event lines |

Notes:

- `send` and `reply` are gated by `WA_SIDECAR_ALLOW_SEND=1` (default off) and a 20/minute rate limit. The adapter maps `send_allowed` to the `send` and `reply` capabilities; `markRead` is always available. The sidecar protocol has no `schedule` method, so no schedule capability is exposed.
- `messages.before` is unix **seconds** (the oldest `time` seen), not a message id. The port's `before?: string` is parsed with `Number()`; a non-numeric value is dropped rather than sent.
- Paging: call `messages` with no `before`, then again with `before` = oldest `time` returned.
- `pair` is a subcommand of the binary (`wa-sidecar pair`), not a socket method.
- `linked` is a subcommand of the binary (`wa-sidecar linked --session-db <path>`). It reads the session store and reports whether it holds a linked device. It never talks to WhatsApp, so it is safe to run right after a pairing. `wa pair` uses it to confirm the link instead of trusting the exit code of the pair process.

## The socket path

The sidecar owns its socket path. It checks the path every second and re-creates it when the file disappears, which is what the operating system does to the per-user temporary directory. The old listener does not unlink the path of the listener that replaced it.

`Close()` only removes the socket file when nothing else answers on it, so a sidecar that is shutting down never deletes the socket of the sidecar that took over.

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
 "reply_to": "<message id, omitted when none>"}
```

- Times are unix seconds. Chats/senders are JIDs (`@s.whatsapp.net`, `@g.us`, `@lid`).
- `text` for media/special messages starts with a tag (`[IMAGE]`, `[VOICE NOTE] 12s`, `[DOCUMENT] name`, …); the adapter's `hasMedia` comes from the `media` field only.
- Per-message `forwarded`, `edited`, `deleted`, `mentions`, and `reactions` are stored in the metadata DB but not sent on the wire; `NetMessage` has no fields for them.

## Events

After `subscribe` ack, each event is one id-less line:

```json
{"event": "message",  "message": {…Message…}}
{"event": "mention",  "message": {…Message…}}
{"event": "reaction", "reaction": {"chat": "<jid>", "chat_name": "<name>",
  "message_id": "3EB0…", "sender": "<jid or \"\">", "sender_name": "<name>",
  "emoji": "👍", "from_me": false}}
```

- `message`: every incoming message **including your own** (`from_me` true; also messages sent from your phone).
- `mention`: a message that @mentions you; also delivered as a `message`.
- `reaction`: `emoji` empty means the reaction was taken back; own reactions have `sender: ""`, `from_me: true`.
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
