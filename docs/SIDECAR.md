# Sidecar API: wa's whatsmeow backend

What `hub/src/adapters/wa-sidecar.ts` relies on. The implementation is in `sidecar/internal/sidecar/`. All names below are placeholders; real chat content never appears here.

## Transport

- Loopback TCP, newline-delimited JSON both ways, one request per line, responses in order.
- The sidecar binds `127.0.0.1` on a port the operating system picks and publishes `host`, `port` and a transport token in `sidecar.addr` (`$WA_SIDECAR_ADDR` overrides; `WA_SIDECAR_SOCKET` is the old name for the same path).
- The endpoint file is `0600` inside a `0700` directory. A TCP port has no mode of its own, so the token is the access control: every connection presents it as its first line and every request repeats it in `auth`.
- Requests on one connection are answered in order; keep the connection open for many requests.
- After `subscribe`, events arrive on the same connection as lines **without** an `id`.

See `docs/TRANSPORT.md` for the transport in full.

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
- `pair` is a subcommand of the binary (`wa-sidecar pair`), not a protocol method.
- `linked` is a subcommand of the binary (`wa-sidecar linked --session-db <path>`). It reads the session store and reports whether it holds a linked device. It never talks to WhatsApp, so it is safe to run right after a pairing. `wa pair` uses it to confirm the link instead of trusting the exit code of the pair process.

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

## Health

The `health` method answers from the state the sidecar already holds: the client, the flags the event handler sets and the counters it keeps. It never waits for the network, so it answers while the link is down, and it says why.

The answer is one object under the top-level `health` key:

```json
{"health": {"state": "ready", "connected": true, "logged_in": true,
            "since": 1700000000, "now": 1700000010,
            "account": {"jid": "…", "push_name": "…"},
            "last_connected": 1700000000, "last_disconnect": 0,
            "last_error": {"message": "…", "code": "…", "at": 1700000000, "permanent": false},
            "reconnect": {"active": false, "attempt": 0, "backoff_ms": 0, "next_at": 0},
            "sync": {"offline_pending": 0, "offline_done": true,
                     "history_chunks": 3, "history_progress": 100, "history_last_at": 1700000005},
            "warnings": [], "keepalive": {"errors": 0, "last_success": 1700000010}},
 "send_allowed": true}
```

`state` is one of `logged_out`, `connecting`, `reconnecting`, `syncing`, `ready`, `error` or `disconnected`. The hub also knows `sidecar_down`, but that is the hub's own state: the sidecar cannot say it, because it cannot say anything when it does not answer at all. A device with no linked session is `logged_out`, which is what a fresh install answers.

The optional keys are absent when they have nothing to say: `account` only when a device is linked, `last_connected` and `last_disconnect` only once they have happened, `last_error` only after a failure, `keepalive` only after a keepalive failure.

## Adapter behavior on top

- One shared connection for all request methods (lazy connect, reconnects on next call after a drop; in-flight requests are rejected).
- `events()` uses a **dedicated** connection that sends `subscribe` and reconnects with backoff (1s doubling to 30s, jittered) on drop or subscribe failure. It yields `{type:"connection",connected:false}` on drop and `{type:"connection",connected:true}` after each successful (re)subscribe.
- Every request times out after 15s by default (`timeoutMs` option).
- `send(chat, text, {replyTo})` maps to `reply` when `replyTo` is set, else `send`.
- `markRead(chat, read)` maps to `mark_read` / `mark_unread`.
