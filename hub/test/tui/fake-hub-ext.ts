// A fake hub for the TUI tests: the same published-endpoint NDJSON protocol as
// hub/test/cli/fake-hub.ts, with mutable chats, messages, drafts, SendGuard
// delays and errors, and a way to drop connections to test reconnects.
//
// The fake hub is a TCP server that publishes its host, its port and a
// transport token in an endpoint file, the same way the real daemon does.
// `path` is that endpoint file.
//
// Fake names only. Never touches the real WhatsApp daemon.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server, type Socket } from "node:net"
import type { AddressInfo } from "node:net"

import type { HealthState } from "../../src/health.ts"
import { hubWire } from "../health-fixtures.ts"

export const TUI_TOKEN = "tui-test-token"

/** The transport token the fake hub publishes in its endpoint file. */
export const TUI_TRANSPORT_TOKEN = "tui-fake-hub-transport-token"

export interface FakeChat {
  chat: string
  name: string
  group: boolean
  unread: number
  mentioned: boolean
  pinned: boolean
  archived: boolean
  lastTime: number
  preview: string
}

export interface FakeMessage {
  id: string
  chat: string
  chatName: string
  sender: string
  senderName: string
  fromMe: boolean
  text: string
  time: number
  hasMedia: boolean
  replyTo?: string
  revoked?: boolean
}

export interface FakeDraft {
  id: string
  chat: { id: string; name: string }
  agent: string
  text: string
  state: "pending" | "sent" | "discarded" | "stale"
  revision: number
  createdAt: number
  updatedAt: number
  history: { text: string; at: number }[]
}

/** The fake link state behind `auth.state`, `auth.login` and `auth.logout`. Fixture only: the real hub has no such methods yet. */
export interface FakeAuth {
  state: "linked" | "unlinked" | "pairing"
  mode: "qr" | "code"
  phone: string
  /** When pairing, the fake links itself after this many ms (0: never, a test flips `state`). */
  autoLinkMs: number
  linkAt: number
  logins: number
}

export interface FakeHubExtOptions {
  /** The client health state the fake hub presents (default `ready`); `hub.health` changes it live. Unset `healthMethod: false` makes the hub answer like one without `health`. */
  health?: HealthState
  /** false: answer `health` as an unknown method, like a hub that predates it. */
  healthMethod?: boolean
  /** Enables the fake `auth.*` methods; without it they answer like a hub that lacks them. */
  auth?: Partial<FakeAuth>
  chats?: FakeChat[]
  messages?: Record<string, FakeMessage[]>
  drafts?: FakeDraft[]
  /** Per-method error responses. */
  errors?: Record<string, { code: string; message: string }>
  /** Delay in ms before answering a method (e.g. send). */
  delays?: Record<string, number>
  /** Events sent right after a subscribe ack. */
  events?: Record<string, unknown>[]
  /** A function called on each request; return a result or `{ error }` to override. */
  onRequest?: (method: string, params: Record<string, unknown>) => unknown
  /** The rows `profiles.list` answers with. */
  profiles?: Record<string, unknown>[]
}

export interface FakeHubExt {
  /** The endpoint file the fake hub publishes its loopback endpoint in. */
  path: string
  dir: string
  /** The host and the port the fake hub listens on. */
  endpoint: { host: string; port: number }
  chats: FakeChat[]
  messages: Record<string, FakeMessage[]>
  drafts: FakeDraft[]
  auth: FakeAuth
  /** The state `health` reports; assign to change it. */
  health: HealthState
  requests: { method: string; params: Record<string, unknown>; auth: string | undefined }[]
  push(event: Record<string, unknown>): void
  /** Drop all live connections, as a hub restart would. */
  dropConnections(): void
  close(): Promise<void>
}

export async function startFakeHubExt(opts: FakeHubExtOptions = {}): Promise<FakeHubExt> {
  const dir = mkdtempSync(join(tmpdir(), "wa-tui-fake-"))
  const path = join(dir, "hub.addr")
  const requests: FakeHubExt["requests"] = []
  const sockets = new Set<Socket>()
  const subscribers = new Set<Socket>()
  const chats = opts.chats ?? defaultChats()
  const messages = opts.messages ?? defaultMessages()
  const drafts = opts.drafts ?? []
  const errors = opts.errors ?? {}
  const delays = opts.delays ?? {}
  const events = opts.events ?? []
  const unixNow = (): number => Math.floor(Date.now() / 1000)
  const live = { health: (opts.health ?? "ready") as HealthState }
  const auth: FakeAuth = { state: "linked", mode: "qr", phone: "+00 000 000 000", autoLinkMs: 0, linkAt: 0, logins: 0, ...opts.auth }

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
          if (line.trim() !== `token ${TUI_TRANSPORT_TOKEN}`) {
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

  function handle(sock: Socket, line: string): void {
    let req: { id?: number; method?: string; params?: Record<string, unknown>; auth?: string }
    try {
      req = JSON.parse(line)
    } catch {
      return
    }
    const method = typeof req.method === "string" ? req.method : ""
    const params = req.params ?? {}
    requests.push({ method, params, auth: req.auth })
    const reply = (payload: unknown): void => {
      const send = (): void => {
        if (!sock.destroyed) sock.write(JSON.stringify({ id: req.id, ...payload }) + "\n")
      }
      const delay = delays[method]
      if (delay && delay > 0) setTimeout(send, delay)
      else send()
    }

    if (req.auth !== TUI_TOKEN) {
      reply({ error: { code: "denied", message: "bad token" } })
      return
    }
    const forced = errors[method]
    if (forced) {
      reply({ error: forced })
      return
    }
    if (opts.onRequest) {
      const custom = opts.onRequest(method, params)
      if (custom !== undefined) {
        reply(custom as Record<string, unknown>)
        return
      }
    }

    switch (method) {
      case "status":
        reply({ result: { connected: live.health === "ready" || live.health === "syncing", send_allowed: true, profile: "human", state: live.health } })
        return
      case "health":
        if (opts.healthMethod === false) reply({ error: { code: "bad_request", message: 'unknown method "health"' } })
        else reply({ result: hubWire(live.health, "human", true, unixNow()) })
        return
      case "chats":
        reply({ result: chats })
        return
      case "read": {
        const chat = String(params.chat ?? "")
        const all = messages[chat] ?? []
        const before = params.before !== undefined ? Number(params.before) : undefined
        const filtered = before !== undefined ? all.filter((msg) => msg.time < before) : all
        const limit = typeof params.limit === "number" ? params.limit : 50
        reply({ result: filtered.slice(-limit) })
        return
      }
      case "draft.list":
        reply({ result: drafts.filter((draft) => draft.state === "pending" || draft.state === "stale") })
        return
      case "draft.approve": {
        const draft = drafts.find((item) => item.id === params.id)
        if (!draft) {
          reply({ error: { code: "not_found", message: "unknown draft" } })
          return
        }
        if (draft.state !== "pending") {
          reply({ error: { code: "bad_request", message: `draft ${draft.id} is ${draft.state}` } })
          return
        }
        const text = typeof params.text === "string" ? params.text : draft.text
        draft.state = "sent"
        const chat = chats.find((item) => item.chat === draft.chat.id)
        const sent: FakeMessage = {
          id: `sent-${draft.id}`,
          chat: draft.chat.id,
          chatName: draft.chat.name,
          sender: "me",
          senderName: "Me",
          fromMe: true,
          text,
          time: Math.floor(Date.now() / 1000),
          hasMedia: false,
        }
        messages[draft.chat.id] = [...(messages[draft.chat.id] ?? []), sent]
        if (chat) chat.preview = text
        reply({ result: draft })
        return
      }
      case "draft.discard": {
        const draft = drafts.find((item) => item.id === params.id)
        if (draft) draft.state = "discarded"
        reply({ result: draft ?? { id: params.id, state: "discarded" } })
        return
      }
      case "send": {
        const chat = String(params.chat ?? "")
        const text = String(params.text ?? "")
        const target = chats.find((item) => item.chat === chat)
        const sent: FakeMessage = {
          id: `sent-${requests.length}`,
          chat,
          chatName: target?.name ?? chat,
          sender: "me",
          senderName: "Me",
          fromMe: true,
          text,
          time: Math.floor(Date.now() / 1000),
          hasMedia: false,
          ...(typeof params.replyTo === "string" ? { replyTo: params.replyTo } : {}),
        }
        messages[chat] = [...(messages[chat] ?? []), sent]
        if (target) {
          target.preview = text
          target.lastTime = sent.time
        }
        reply({ result: { ok: true } })
        return
      }
      case "mark_read": {
        const target = chats.find((item) => item.chat === params.chat)
        if (target) {
          target.unread = 0
          target.mentioned = false
        }
        reply({ result: { ok: true } })
        return
      }
      case "archive": {
        const target = chats.find((item) => item.chat === params.chat)
        if (target) {
          target.archived = params.archive !== false
        }
        reply({ result: { ok: true } })
        return
      }
      case "pin_chat": {
        const target = chats.find((item) => item.chat === params.chat)
        const pinned = params.pinned !== false
        if (target) target.pinned = pinned
        reply({ result: { ok: true, chat: params.chat, pinned } })
        return
      }
      case "delete_messages": {
        const chat = String(params.chat ?? "")
        const ids = Array.isArray(params.ids) ? params.ids.filter((id): id is string => typeof id === "string") : []
        const mode = params.mode === "everyone" ? "everyone" : "me"
        const list = messages[chat] ?? []
        const idSet = new Set(ids)
        if (mode === "me") {
          messages[chat] = list.filter((message) => !idSet.has(message.id))
        } else {
          messages[chat] = list.map((message) => (idSet.has(message.id) ? { ...message, revoked: true, hasMedia: false } : message))
        }
        reply({ result: { ok: true, mode, deleted: ids, failed: [] } })
        return
      }
      case "refresh":
        reply({ result: { state: "requested", request_id: "fake-refresh", chats: 10, messages_per_chat: 10 } })
        return
      case "backfill":
        reply({ result: { state: "requested", request_id: "fake-backfill", chat: params.chat, count: 50 } })
        return
      case "auth.state":
      case "auth.login":
      case "auth.logout": {
        if (!opts.auth) {
          reply({ error: { code: "bad_request", message: `unknown method ${method}` } })
          return
        }
        if (method === "auth.login") {
          auth.state = "pairing"
          auth.mode = params.mode === "code" ? "code" : "qr"
          auth.logins += 1
          auth.linkAt = auth.autoLinkMs > 0 ? Date.now() + auth.autoLinkMs : 0
        } else if (method === "auth.logout") {
          auth.state = "unlinked"
          auth.linkAt = 0
        } else if (auth.state === "pairing" && auth.linkAt > 0 && Date.now() >= auth.linkAt) {
          auth.state = "linked"
        }
        const view: Record<string, unknown> = { state: auth.state }
        if (auth.state === "linked") view.phone = auth.phone
        if (auth.state === "pairing") {
          view.mode = auth.mode
          if (auth.mode === "qr") view.qr = `2@fixture-qr-${auth.logins},${"AbCdEf0123456789+/=".repeat(6)},fake-noise-key,fake-adv-secret`
          else view.code = "FAKE-1234"
        }
        reply({ result: view })
        return
      }
      case "profiles.list": {
        reply({
          result: opts.profiles ?? [
            { name: "human", readChats: ["*"], readWindowDays: null, readFields: ["text", "time"], draftChats: ["*"] },
            { name: "assistant", readChats: ["Team*"], readWindowDays: 30, readFields: ["text"], draftChats: ["Team*"] },
          ],
        })
        return
      }
      case "subscribe": {
        reply({ result: { subscribed: true } })
        subscribers.add(sock)
        for (const ev of events) sock.write(JSON.stringify(ev) + "\n")
        return
      }
      default:
        reply({ error: { code: "bad_request", message: `unknown method ${method}` } })
    }
  }

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const address = server.address() as AddressInfo
  // The endpoint file is the only source of truth for where the fake hub
  // listens: the port and the transport token are in it.
  writeFileSync(path, `host=127.0.0.1\nport=${address.port}\ntoken=${TUI_TRANSPORT_TOKEN}\n`, { mode: 0o600 })

  return {
    path,
    dir,
    endpoint: { host: "127.0.0.1", port: address.port },
    chats,
    messages,
    drafts,
    auth,
    get health() {
      return live.health
    },
    set health(state: HealthState) {
      live.health = state
    },
    requests,
    push(event: Record<string, unknown>) {
      for (const sock of subscribers) sock.write(JSON.stringify(event) + "\n")
    },
    dropConnections() {
      for (const sock of sockets) sock.destroy()
    },
    close() {
      for (const sock of sockets) sock.destroy()
      return new Promise<void>((resolve) => {
        server.close(() => {
          rmSync(dir, { recursive: true, force: true })
          resolve()
        })
      })
    },
  }
}

export function defaultChats(): FakeChat[] {
  return [
    {
      chat: "p_1",
      name: "family-ppas",
      group: true,
      unread: 2,
      mentioned: true,
      pinned: true,
      archived: false,
      lastTime: 1800000000,
      preview: "see you monday",
    },
    {
      chat: "p_2",
      name: "boss",
      group: false,
      unread: 0,
      mentioned: false,
      pinned: false,
      archived: false,
      lastTime: 1799999000,
      preview: "ok",
    },
    {
      chat: "p_3",
      name: "weekend-hikers",
      group: true,
      unread: 1,
      mentioned: false,
      pinned: false,
      archived: false,
      lastTime: 1799998000,
      preview: "trail map",
    },
  ]
}

export function defaultMessages(): Record<string, FakeMessage[]> {
  return {
    p_1: [
      {
        id: "m1",
        chat: "p_1",
        chatName: "family-ppas",
        sender: "p_a",
        senderName: "Ana",
        fromMe: false,
        text: "hi",
        time: 1799999000,
        hasMedia: false,
      },
      {
        id: "m2",
        chat: "p_1",
        chatName: "family-ppas",
        sender: "p_b",
        senderName: "Me",
        fromMe: true,
        text: "see you monday",
        time: 1800000000,
        hasMedia: false,
        replyTo: "m1",
      },
    ],
    p_2: [
      {
        id: "m3",
        chat: "p_2",
        chatName: "boss",
        sender: "p_c",
        senderName: "Bo",
        fromMe: false,
        text: "ok",
        time: 1799999000,
        hasMedia: false,
      },
    ],
    p_3: [],
  }
}
