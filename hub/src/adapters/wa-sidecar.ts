// NetworkPort adapter for wa's whatsmeow sidecar: newline-delimited JSON over
// the sidecar's published loopback endpoint. Envelope
// {"id":N,"method":..,"params":..} -> {"id":N,"result":..} | {"id":N,"error":".."};
// events arrive as id-less lines on a subscribed connection. Protocol
// reference: docs/SIDECAR.md.
//
// The sidecar publishes a loopback TCP endpoint and a transport token. The
// connection presents the token as its first line, and every request repeats
// it: a TCP port has no 0600 mode, so the token is the access control.

import { connect, type Socket } from "node:net"
import { hubHandshake, readEndpointFile, TRANSPORT_DENIED } from "../hubaddr.ts"
import { readSidecarAddr, sidecarAddrPath } from "../sidecar/addr.ts"
import type {
  ChatSummary,
  NetEvent,
  NetMessage,
  NetworkCapabilities,
  NetworkPort,
  NetworkStatus,
} from "../ports.ts"

/**
 * The sidecar's published endpoint file.
 *
 * @deprecated The name is left over from the unix socket days: the value is
 *   the path of the endpoint file the sidecar publishes.
 */
export function socketPath(): string {
  return sidecarAddrPath()
}

/** Where the sidecar is reachable. */
export interface SidecarEndpoint {
  kind: "tcp"
  host: string
  port: number
  token: string
}

/**
 * What the sidecar reports about itself.
 *
 * The paired state is the session store holding a linked device. An older
 * sidecar does not report it, so it stays unknown when it is absent.
 */
export interface SidecarStatus extends NetworkStatus {
  paired?: boolean
}

export interface WaSidecarOptions {
  /** The published endpoint file; default: `<stateDir>/sidecar.addr`. */
  path?: string
  timeoutMs?: number // per-request timeout; default 15000
  reconnectBaseMs?: number // first backoff; default 1000
  reconnectMaxMs?: number // backoff cap; default 30000
  /**
   * The endpoint to use, whatever the platform.
   *
   * The endpoint is normally read from the published endpoint file. This
   * option says the same thing on another host, so the path is testable
   * everywhere.
   */
  endpoint?: SidecarEndpoint
}

// Wire shapes (snake_case), all fields optional: the sidecar omits empties.
interface WireChat {
  chat?: string
  name?: string
  group?: boolean
  unread?: number
  mentioned?: boolean
  pinned?: boolean
  archived?: boolean
  last_time?: number
  preview?: string
}

interface WireMessage {
  id?: string
  chat?: string
  chat_name?: string
  sender?: string
  sender_name?: string
  from_me?: boolean
  time?: number
  text?: string
  media?: string
  reply_to?: string
}

interface WireReaction {
  chat?: string
  message_id?: string
  emoji?: string
  sender?: string
  from_me?: boolean
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** One request on the wire. The token is only there for the loopback endpoint. */
interface SidecarRequest {
  id: number
  method: string
  params: Record<string, unknown>
  auth?: string
}

/** One NDJSON connection to the sidecar. Shared by requests and the event stream. */
class Conn {
  private resolveEndpoint: () => SidecarEndpoint
  private timeoutMs: number
  private sock: Socket | null = null
  private buf = ""
  private nextId = 0
  private pending = new Map<number, Pending>()
  private connecting: Promise<Socket> | null = null
  private closed = false
  private didClose = false
  private resolveClosed: () => void = () => {}
  /** The transport token of the live connection; null when there is none. */
  private token: string | null = null
  readonly waitClosed: Promise<void>
  onEvent: ((msg: Record<string, unknown>) => void) | null = null

  constructor(resolveEndpoint: () => SidecarEndpoint, timeoutMs: number) {
    this.resolveEndpoint = resolveEndpoint
    this.timeoutMs = timeoutMs
    this.waitClosed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve
    })
  }

  connect(): Promise<Socket> {
    if (this.sock) {
      return Promise.resolve(this.sock)
    }
    if (this.closed) {
      return Promise.reject(new Error("sidecar connection closed"))
    }
    if (this.connecting) {
      return this.connecting
    }
    this.connecting = new Promise<Socket>((resolve, reject) => {
      let endpoint: SidecarEndpoint
      try {
        endpoint = this.resolveEndpoint()
      } catch (e) {
        this.connecting = null
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      const sock = connect({ host: endpoint.host, port: endpoint.port })
      sock.setEncoding("utf8")
      const fail = (error: Error) => {
        this.connecting = null
        sock.destroy()
        reject(error)
      }
      sock.once("error", fail)
      sock.once("connect", () => {
        this.connecting = null
        if (this.closed) {
          sock.destroy()
          reject(new Error("sidecar connection closed"))
          return
        }
        this.sock = sock
        // The transport token is the access control on the loopback
        // endpoint: it opens the connection, and the NDJSON framing starts
        // after this line.
        this.token = endpoint.token
        sock.write(hubHandshake(endpoint.token) + "\n")
        sock.on("data", (chunk: string) => this.onData(chunk))
        sock.on("error", () => this.onClose())
        sock.on("close", () => this.onClose())
        resolve(sock)
      })
    })
    return this.connecting
  }

  private onData(chunk: string) {
    this.buf += chunk
    let nl = this.buf.indexOf("\n")
    while (nl >= 0) {
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + 1)
      if (line.trim()) {
        this.onLine(line)
      }
      nl = this.buf.indexOf("\n")
    }
  }

  private onLine(line: string) {
    if (line.trim() === TRANSPORT_DENIED) {
      // The sidecar refused the transport token: the connection is of no use.
      this.onClose()
      return
    }
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id)
      if (!p) {
        return
      }
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error !== undefined && msg.error !== null) {
        p.reject(new Error(String(msg.error)))
      } else {
        p.resolve(msg.result)
      }
      return
    }
    // No id: an event line (only meaningful on a subscribed connection).
    this.onEvent?.(msg)
  }

  private onClose() {
    const sock = this.sock
    this.sock = null
    this.buf = ""
    for (const [id, p] of this.pending) {
      this.pending.delete(id)
      clearTimeout(p.timer)
      p.reject(new Error("wa sidecar closed the connection"))
    }
    sock?.destroy()
    if (!this.didClose) {
      this.didClose = true
      this.resolveClosed()
    }
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.connect().then(
      () =>
        new Promise<unknown>((resolve, reject) => {
          if (this.closed || !this.sock) {
            reject(new Error("sidecar connection closed"))
            return
          }
          const id = ++this.nextId
          const timer = setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`timeout calling ${method}`))
          }, this.timeoutMs)
          this.pending.set(id, { resolve, reject, timer })
          const payload: SidecarRequest = { id, method, params }
          if (this.token !== null) {
            // The loopback endpoint has no 0600 mode: the transport token
            // is repeated on every request.
            payload.auth = this.token
          }
          this.sock?.write(JSON.stringify(payload) + "\n")
        }),
    )
  }

  close() {
    this.closed = true
    const sock = this.sock
    this.sock = null
    sock?.destroy()
    this.onClose()
  }
}

/** FIFO of events pushed by socket callbacks, drained by the async iterator. */
class PushQueue<T> {
  private buf: T[] = []
  private waiters: Array<(r: IteratorResult<T>) => void> = []
  private finished = false

  push(v: T) {
    const w = this.waiters.shift()
    if (w) {
      w({ value: v, done: false })
    } else {
      this.buf.push(v)
    }
  }

  finish() {
    this.finished = true
    for (const w of this.waiters.splice(0)) {
      w({ value: undefined, done: true })
    }
  }

  next(): Promise<IteratorResult<T>> {
    const v = this.buf.shift()
    if (v !== undefined) {
      return Promise.resolve({ value: v, done: false })
    }
    if (this.finished) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise<IteratorResult<T>>((resolve) => {
      this.waiters.push(resolve)
    })
  }
}

const SUBSCRIBE_EVENTS = ["message", "mention", "reaction"]

function toChatSummary(c: WireChat): ChatSummary {
  return {
    chat: c.chat ?? "",
    name: c.name ?? "",
    group: c.group === true,
    unread: c.unread ?? 0,
    mentioned: c.mentioned === true,
    pinned: c.pinned === true,
    archived: c.archived === true,
    lastTime: c.last_time ?? 0,
    preview: c.preview ?? "",
  }
}

function toNetMessage(m: WireMessage): NetMessage {
  const out: NetMessage = {
    id: m.id ?? "",
    chat: m.chat ?? "",
    chatName: m.chat_name ?? "",
    sender: m.sender ?? "",
    fromMe: m.from_me === true,
    text: m.text ?? "",
    time: m.time ?? 0,
    hasMedia: typeof m.media === "string" && m.media.length > 0,
  }
  if (typeof m.sender_name === "string" && m.sender_name.length > 0) {
    out.senderName = m.sender_name
  }
  if (typeof m.reply_to === "string" && m.reply_to.length > 0) {
    out.replyTo = m.reply_to
  }
  return out
}

function toNetEvent(msg: Record<string, unknown>): NetEvent | null {
  const ev = msg.event
  if (ev === "message" || ev === "mention") {
    const m = (msg.message ?? {}) as WireMessage
    return { type: ev, message: toNetMessage(m) }
  }
  if (ev === "reaction") {
    const r = (msg.reaction ?? {}) as WireReaction
    const sender = typeof r.sender === "string" ? r.sender : ""
    return {
      type: "reaction",
      chat: r.chat ?? "",
      messageId: r.message_id ?? "",
      emoji: r.emoji ?? "",
      from: sender !== "" ? sender : r.from_me === true ? "me" : "",
    }
  }
  return null // reminder and anything unknown: no NetEvent equivalent
}

function backoffDelay(baseMs: number, attempt: number): number {
  const exp = Math.min(baseMs * 2 ** attempt, 2_000_000_000)
  return Math.round(exp * (0.75 + Math.random() * 0.5))
}

export class WaSidecar implements NetworkPort {
  readonly id = "wa"

  private path: string
  private timeoutMs: number
  private baseMs: number
  private maxMs: number
  private req: Conn | null = null
  private conns = new Set<Conn>()
  private closed = false
  private eventTimer: ReturnType<typeof setTimeout> | null = null
  private eventWakeResolve: (() => void) | null = null
  private endpointOverride: SidecarEndpoint | undefined

  constructor(opts: WaSidecarOptions = {}) {
    this.path = opts.path ?? socketPath()
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.baseMs = opts.reconnectBaseMs ?? 1_000
    this.maxMs = opts.reconnectMaxMs ?? 30_000
    this.endpointOverride = opts.endpoint
  }

  /**
   * Where the sidecar is reachable right now.
   *
   * It is resolved on every attempt, not once: the sidecar publishes a new
   * port when it restarts, and a client that cached the old one would talk
   * to nothing.
   */
  private endpoint(): SidecarEndpoint {
    if (this.endpointOverride) return this.endpointOverride
    const addr = readSidecarAddr(this.path)
    if (!addr) {
      const file = readEndpointFile(this.path)
      if (file.kind === "missing") {
        throw new Error(
          `the sidecar has published no endpoint; ${this.path} is missing. Start the daemon with: wa daemon start`,
        )
      }
      if (file.kind === "unreadable") {
        throw new Error(
          `the sidecar endpoint file ${this.path} cannot be read: ${file.reason}. Run: wa doctor`,
        )
      }
      // The file is there and holds an endpoint, but the address could not be
      // read: the port is not usable.
      throw new Error(
        `the sidecar endpoint file ${this.path} does not hold a usable endpoint. Repair it with: wa daemon stop && wa daemon start`,
      )
    }
    return { kind: "tcp", host: addr.host, port: addr.port, token: addr.token }
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("adapter closed"))
    }
    if (!this.req) {
      this.req = new Conn(() => this.endpoint(), this.timeoutMs)
      this.conns.add(this.req)
    }
    return this.req.call(method, params)
  }

  async status(): Promise<SidecarStatus> {
    const r = (await this.request("status")) as {
      connected?: boolean
      send_allowed?: boolean
      logged_out?: boolean
      paired?: boolean
    }
    const allowed = r.send_allowed === true
    const out: SidecarStatus = {
      connected: r.connected === true,
      capabilities: {
        send: allowed,
        reply: allowed,
        markRead: true,
      },
      // The sidecar knows when WhatsApp logged the device out; wa never
      // re-pairs on its own, so the state has to reach the surfaces.
      loggedOut: r.logged_out === true,
    }
    // Paired means the session store holds a linked device. An older sidecar
    // does not report it, so the state stays unknown when it is absent.
    if (r.paired !== undefined) out.paired = r.paired
    return out
  }

  async chats(opts: { limit?: number } = {}): Promise<ChatSummary[]> {
    const params: Record<string, unknown> = {}
    if (opts.limit !== undefined) {
      params.limit = opts.limit
    }
    const rows = (await this.request("chats", params)) as WireChat[] | null
    return (rows ?? []).map(toChatSummary)
  }

  async messages(
    chat: string,
    opts: { limit?: number; before?: string } = {},
  ): Promise<NetMessage[]> {
    const params: Record<string, unknown> = { chat }
    if (opts.limit !== undefined) {
      params.limit = opts.limit
    }
    if (opts.before !== undefined) {
      const before = Number(opts.before)
      if (Number.isFinite(before)) {
        params.before = before
      }
    }
    const rows = (await this.request("messages", params)) as WireMessage[] | null
    return (rows ?? []).map(toNetMessage)
  }

  async search(
    query: string,
    opts: { chat?: string; limit?: number } = {},
  ): Promise<NetMessage[]> {
    const params: Record<string, unknown> = { query }
    if (opts.chat !== undefined) {
      params.chat = opts.chat
    }
    if (opts.limit !== undefined) {
      params.limit = opts.limit
    }
    const rows = (await this.request("search", params)) as WireMessage[] | null
    return (rows ?? []).map(toNetMessage)
  }

  async send(chat: string, text: string, opts: { replyTo?: string } = {}): Promise<void> {
    if (opts.replyTo) {
      await this.request("reply", { chat, text, reply_to: opts.replyTo })
    } else {
      await this.request("send", { chat, text })
    }
  }

  async markRead(chat: string, read: boolean): Promise<void> {
    await this.request(read ? "mark_read" : "mark_unread", { chat })
  }

  private interruptibleSleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.eventWakeResolve = resolve
      this.eventTimer = setTimeout(() => {
        this.eventTimer = null
        this.eventWakeResolve = null
        resolve()
      }, ms)
    })
  }

  private wakeEvents() {
    if (this.eventTimer) {
      clearTimeout(this.eventTimer)
      this.eventTimer = null
    }
    const r = this.eventWakeResolve
    this.eventWakeResolve = null
    r?.()
  }

  async *events(): AsyncIterable<NetEvent> {
    const q = new PushQueue<NetEvent>()
    const holder: { conn: Conn | null } = { conn: null }
    let stop = false
    const driver = (async () => {
      let attempt = 0
      let up = false
      while (!stop && !this.closed) {
        const conn = new Conn(() => this.endpoint(), this.timeoutMs)
        holder.conn = conn
        this.conns.add(conn)
        conn.onEvent = (msg) => {
          const ev = toNetEvent(msg)
          if (ev) {
            q.push(ev)
          }
        }
        try {
          await conn.connect()
          await conn.call("subscribe", { events: SUBSCRIBE_EVENTS })
          up = true
          attempt = 0
          q.push({ type: "connection", connected: true })
          await conn.waitClosed
        } catch {
          // connect or subscribe failed; fall through to backoff
        } finally {
          conn.close()
          this.conns.delete(conn)
          if (holder.conn === conn) {
            holder.conn = null
          }
        }
        if (stop || this.closed) {
          break
        }
        if (up) {
          up = false
          q.push({ type: "connection", connected: false })
        }
        const delay = Math.min(backoffDelay(this.baseMs, attempt), this.maxMs)
        attempt += 1
        await this.interruptibleSleep(delay)
      }
      q.finish()
    })()
    driver.catch(() => q.finish())
    try {
      for (;;) {
        const r = await q.next()
        if (r.done) {
          return
        }
        yield r.value
      }
    } finally {
      stop = true
      this.wakeEvents()
      holder.conn?.close()
      await driver
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.wakeEvents()
    this.eventTimer = null
    for (const c of this.conns) {
      c.close()
    }
    this.conns.clear()
    this.req = null
  }
}
