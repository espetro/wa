# Hub API (v0)

Transport: a unix socket at `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock` (`WA_SOCKET` overrides). The directory is mode 0700 and the socket is 0600. Behind a `Transport` interface so Windows can swap it later.

Framing: newline-delimited JSON.

```
-> {"id":1,"method":"chats","params":{"limit":20},"auth":"<token>"}
<- {"id":1,"result":[...]}            or {"id":1,"error":{"code":"denied","message":"..."}}
```

Error codes: `denied` (profile forbids), `bad_request`, `unavailable` (sidecar down), `not_found`, `internal`.

## Auth

Every connection sends `auth` on its first request (a token). Tokens map to a profile (see `hub/src/profile.ts`). The built-in `human` profile is used by `wa tui` and `wa send`, is created at first start with a random token in `$XDG_STATE_HOME/wa/human.token` (0600), and is the only profile allowed `send` and `draft.approve`. Agent tokens come from `wa token create --profile <name>`.

## Methods

Reads (filtered through the profile: chat globs, window, fields, id aliasing):

- `status` -> `{connected, send_allowed, profile, logged_out, sidecar, paired, reason}`

`sidecar` says which of the three states the stack is in: `connected` (the sidecar answered and WhatsApp is linked), `up` (the sidecar answered but WhatsApp is not connected) or `unreachable` (nothing answered on the socket). `reason` and, for the CLI and the MCP server, `action` say what to do about it.
- `chats {limit?}` -> `ChatSummary[]` (names visible, jids aliased for agent profiles)
- `read {chat, limit?, before?}` -> messages
- `search {query, chat?, limit?}` -> messages
- `subscribe {events?}` -> ack, then one JSON event per line (`message`, `mention`, `reaction`, `draft.*`), filtered like reads

Drafts (agent-safe writes):

- `draft.put {chat, text, replyTo?, note?}` -> Draft
- `draft.list {chat?}` -> Draft[]
- `draft.discard {id}` -> Draft

Human only:

- `draft.approve {id, text?}` -> sends through SendGuard, returns the Draft
- `send {chat, text, replyTo?}` -> SendGuard, then NetworkPort.send
- `mark_read {chat, read}`

Admin (human only): `token.create {profile}`, `token.revoke {id}`, `profiles.list`.

## Audit and logs

Every request writes one AuditEntry (no bodies, no raw jids) to `$XDG_STATE_HOME/wa/audit.jsonl`. Debug logs use the same redaction.
