// A fake hub speaking docs/PROTOCOL.md over a published loopback endpoint,
// for the CLI tests. No daemon, no network, no WhatsApp: it answers a fixed
// set of methods.
//
// The fake hub is a TCP server that publishes its host, its port and a
// transport token in an endpoint file, the same way the real daemon does. The
// endpoint file is the only source of truth for where the fake hub listens:
// `path` is that file.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server, type Socket } from "node:net"
import type { AddressInfo } from "node:net"

import type { HealthState } from "../../src/health.ts"
import { hubWire } from "../health-fixtures.ts"

export const TOKEN = "test-token"

/** The transport token the fake hub publishes in its endpoint file. */
export const TRANSPORT_TOKEN = "fake-hub-transport-token"

export interface FakeHubOptions {
  /** Methods that answer with `{ code, message }` instead of a result. */
  errors?: Record<string, { code: string; message: string }>
  /** The events pushed after a `subscribe` ack. */
  events?: Record<string, unknown>[]
  /** Destroy the subscriber socket immediately after the subscribe ack (close race). */
  closeAfterSubscribe?: boolean
  /** Write the subscribe ack and the first events in one socket write. */
  coalesceSubscribeEvents?: boolean
  /** Present this client health state on `health` (and `state` on `status`). Unset: an old hub that has no `health`. */
  health?: HealthState
  /** Require this token; a wrong one answers `denied`. */
  token?: string
  /** Override the `status` result. */
  status?: Record<string, unknown>
  /** The rows `profiles.list` answers with. */
  profiles?: Record<string, unknown>[]
}

export interface FakeHub {
  /** The endpoint file the fake hub publishes its loopback endpoint in. */
  path: string
  dir: string
  /** The host and the port the fake hub listens on. */
  endpoint: { host: string; port: number }
  /** The requests the fake hub received, in order. */
  requests: { method: string; params: Record<string, unknown>; auth: string | undefined }[]
  /** Push an event to every subscribed client. */
  push(event: Record<string, unknown>): void
  /** Destroy every client connection; the listener stays up. */
  dropConnections(): void
  /** Destroy client connections, stop listening, and remove the socket dir. */
  close(): Promise<void>
}

const CHATS = [
  { chat: "p_1", name: "family-ppas", group: true, unread: 2, mentioned: false, pinned: true, archived: false, lastTime: 1800000000, preview: "see you monday" },
  { chat: "p_2", name: "boss", group: false, unread: 0, mentioned: false, pinned: false, archived: false, lastTime: 1799999000, preview: "ok" },
]

const MESSAGES = [
  { id: "m1", chat: "p_1", chatName: "family-ppas", sender: "p_a", senderName: "Ana", fromMe: false, text: "hi", time: 1799999000, hasMedia: false },
  { id: "m2", chat: "p_1", chatName: "family-ppas", sender: "p_b", senderName: "Me", fromMe: true, text: "see you monday", time: 1800000000, hasMedia: false },
]

const DRAFTS = [
  {
    id: "d1",
    chat: { id: "p_1", name: "family-ppas" },
    agent: "agent",
    text: "see you monday at 8",
    state: "pending",
    revision: 1,
    createdAt: 1800000000,
    updatedAt: 1800000000,
    history: [],
  },
]

export async function startFakeHub(opts: FakeHubOptions = {}): Promise<FakeHub> {
  const dir = mkdtempSync(join(tmpdir(), "wa-fake-hub-"))
  const path = join(dir, "hub.addr")
  const requests: FakeHub["requests"] = []
  const subscribers = new Set<Socket>()
  const errors = opts.errors ?? {}
  const events = opts.events ?? []
  const expectedToken = opts.token ?? TOKEN

  const sockets = new Set<Socket>()
  const server: Server = createServer((sock) => {
    sockets.add(sock)
    let buf = ""
    let handshakeDone = false
    sock.setEncoding("utf8")
    sock.on("data", (chunk: string) => {
      buf += chunk
      let nl = buf.indexOf("\n")
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!handshakeDone) {
          // The transport token opens the connection: a wrong one is refused
          // before the client may speak the protocol.
          handshakeDone = true
          if (line.trim() !== `token ${TRANSPORT_TOKEN}`) {
            sock.write("denied\n")
            sock.destroy()
            return
          }
          sock.write("ok\n")
        } else if (line.trim()) {
          handle(sock, line)
        }
        nl = buf.indexOf("\n")
      }
    })
    sock.on("close", () => {
      sockets.delete(sock)
      subscribers.delete(sock)
    })
    sock.on("error", () => {})
  })

  function handle(sock: Socket, line: string) {
    let req: { id?: number; method?: string; params?: Record<string, unknown>; auth?: string }
    try {
      req = JSON.parse(line)
    } catch {
      return
    }
    const method = typeof req.method === "string" ? req.method : ""
    requests.push({ method, params: req.params ?? {}, auth: req.auth })

    if (req.auth !== expectedToken) {
      sock.write(JSON.stringify({ id: req.id, error: { code: "denied", message: "bad token" } }) + "\n")
      return
    }

    const forced = errors[method]
    if (forced) {
      sock.write(JSON.stringify({ id: req.id, error: forced }) + "\n")
      return
    }

    switch (method) {
      case "status":
        sock.write(JSON.stringify({ id: req.id, result: opts.status ?? { connected: true, send_allowed: true, profile: "reader" } }) + "\n")
        return
      case "health":
        if (!opts.health) {
          sock.write(JSON.stringify({ id: req.id, error: { code: "bad_request", message: 'unknown method "health"' } }) + "\n")
          return
        }
        sock.write(JSON.stringify({ id: req.id, result: hubWire(opts.health) }) + "\n")
        return
      case "chats":
        sock.write(JSON.stringify({ id: req.id, result: CHATS }) + "\n")
        return
      case "read":
        sock.write(JSON.stringify({ id: req.id, result: MESSAGES }) + "\n")
        return
      case "search":
        sock.write(JSON.stringify({ id: req.id, result: [MESSAGES[1]] }) + "\n")
        return
      case "refresh":
        sock.write(JSON.stringify({ id: req.id, result: { state: "answered", conversations: 3, messages: 12, has_more: false } }) + "\n")
        return
      case "backfill":
        sock.write(JSON.stringify({ id: req.id, result: { state: "answered", conversations: 1, messages: 40, has_more: true } }) + "\n")
        return
      case "draft.put":
        sock.write(JSON.stringify({ id: req.id, result: DRAFTS[0] }) + "\n")
        return
      case "draft.list":
        sock.write(JSON.stringify({ id: req.id, result: DRAFTS }) + "\n")
        return
      case "draft.discard":
        sock.write(JSON.stringify({ id: req.id, result: { ...DRAFTS[0], state: "discarded" } }) + "\n")
        return
      case "send":
        sock.write(JSON.stringify({ id: req.id, result: { sent: true } }) + "\n")
        return
      case "auth.logout":
        sock.write(JSON.stringify({ id: req.id, result: { state: "unlinked" } }) + "\n")
        return
      case "token.create":
        sock.write(JSON.stringify({ id: req.id, result: { id: "tok_1", profile: req.params?.profile, token: "new-token" } }) + "\n")
        return
      case "token.revoke":
        sock.write(JSON.stringify({ id: req.id, result: { revoked: true, id: req.params?.id } }) + "\n")
        return
      case "profiles.list":
        sock.write(
          JSON.stringify({
            id: req.id,
            result: opts.profiles ?? [
              { name: "human", readChats: ["*"], readWindowDays: null, readFields: ["text", "time"], draftChats: ["*"] },
              { name: "assistant", readChats: ["Team*"], readWindowDays: 30, readFields: ["text"], draftChats: ["Team*"] },
            ],
          }) + "\n",
        )
        return
      case "subscribe": {
        const ack = JSON.stringify({ id: req.id, result: { subscribed: true } }) + "\n"
        if (opts.coalesceSubscribeEvents) {
          // One write: the client reads the ack and the events in a single
          // chunk, before the subscribe promise settles.
          subscribers.add(sock)
          let payload = ack
          for (const ev of events) payload += JSON.stringify(ev) + "\n"
          sock.write(payload)
          return
        }
        // Flush the ack before pushing initial events. Writing them in the
        // same tick coalesces them into one TCP chunk, which the client reads
        // before `subscribe()` has registered its event handler.
        sock.write(ack, () => {
          if (opts.closeAfterSubscribe) {
            sock.destroy()
            return
          }
          subscribers.add(sock)
          for (const ev of events) sock.write(JSON.stringify(ev) + "\n")
        })
        return
      }
      default:
        sock.write(JSON.stringify({ id: req.id, error: { code: "bad_request", message: `unknown method ${method}` } }) + "\n")
    }
  }

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const address = server.address() as AddressInfo
  // The endpoint file is the only source of truth for where the fake hub
  // listens: the port and the transport token are in it.
  writeFileSync(path, `host=127.0.0.1\nport=${address.port}\ntoken=${TRANSPORT_TOKEN}\n`, { mode: 0o600 })

  return {
    path,
    dir,
    endpoint: { host: "127.0.0.1", port: address.port },
    requests,
    push(event: Record<string, unknown>) {
      for (const sock of subscribers) sock.write(JSON.stringify(event) + "\n")
    },
    dropConnections() {
      for (const sock of sockets) sock.destroy()
      subscribers.clear()
    },
    close() {
      // server.close() alone waits for open client sockets forever, which
      // used to deadlock teardown when a spawned CLI was still connected.
      for (const sock of sockets) sock.destroy()
      subscribers.clear()
      sockets.clear()
      return new Promise<void>((resolve) => {
        server.close(() => {
          rmSync(dir, { recursive: true, force: true })
          resolve()
        })
      })
    },
  }
}
