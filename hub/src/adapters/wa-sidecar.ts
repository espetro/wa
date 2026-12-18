// NetworkPort adapter for wa's whatsmeow sidecar: newline-delimited JSON over
// a unix socket. Envelope {"id":N,"method":..,"params":..} -> {"id":N,"result":..}
// | {"id":N,"error":".."}; events arrive as id-less lines on a subscribed
// connection. Protocol reference: docs/SIDECAR.md.

import { connect, type Socket } from "node:net"
import { sidecarSocketPath } from "../cli/paths.ts"
import { healthFromStatus, parseSidecarHealth, type NetHealth } from "../health.ts"
import type {
  ChatSummary,
  NetEvent,
  NetMessage,
  NetworkCapabilities,
  NetworkPort,
  NetworkStatus,
} from "../ports.ts"

/** The sidecar socket path: WA_SIDECAR_SOCKET wins, else wa's runtime dir. */
export function socketPath(): string {
  return sidecarSocketPath()
}

/**
 * The sidecar did not answer: the socket path is gone, or nothing listens on
 * it. A protocol error is not this: the sidecar answered and said no.
 */
export class SidecarUnreachableError extends Error {
  readonly unreachable = true
  constructor(message: string) {
    super(message)
    this.name = "SidecarUnreachableError"
  }
}

export interface WaSidecarOptions {
  path?: string // unix socket path; default socketPath()
  timeoutMs?: number // per-request timeout; default 15000
  reconnectBaseMs?: number // first backoff; default 1000
  reconnectMaxMs?: number // backoff cap; default 30000
  /** Extra attempts when the socket does not answer; default 2. */
  retryAttempts?: number
  /** Delay between those attempts; default 250ms. */
  retryDelayMs?: number
  /**
   * Called when a connection attempt finds no sidecar on the socket. The hub
   * uses it to start a sidecar again when the one it had is gone.
   */
  onUnreachable?: (error: Error) => void | Promise<void>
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

/** One NDJSON connection to the sidecar. Shared by requests and the event stream. */
class Conn {
  private path: string
  private timeoutMs: number
  private sock: Socket | null = null
  private buf = ""
  private nextId = 0
  private pending = new Map<number, Pending>()
  private connecting: Promise<Socket> | null = null
  private closed = false
  private didClose = false
  private resolveClosed: () => void = () => {}
  readonly waitClosed: Promise<void>
  onEvent: ((msg: Record<string, unknown>) => void) | null = null

  constructor(path: string, timeoutMs: number) {
    this.path = path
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
      const sock = connect({ path: this.path })
      sock.setEncoding("utf8")
      const fail = (error: Error) => {
        this.connecting = null
        sock.destroy()
        reject(new SidecarUnreachableError(error.message))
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
          this.sock?.write(JSON.stringify({ id, method, params }) + "\n")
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** True when the error means "the sidecar did not answer". */
export function isUnreachable(e: unknown): boolean {
  return e instanceof SidecarUnreachableError || (e instanceof Error && e.message.startsWith("connect "))
}

export class WaSidecar implements NetworkPort {
  readonly id = "wa"

  private path: string
  private timeoutMs: number
  private baseMs: number
  private maxMs: number
  private retryAttempts: number
  private retryDelayMs: number
  private onUnreachable: ((error: Error) => void | Promise<void>) | null
  private req: Conn | null = null
  private conns = new Set<Conn>()
  private closed = false
  private eventTimer: ReturnType<typeof setTimeout> | null = null
  private eventWakeResolve: (() => void) | null = null

  constructor(opts: WaSidecarOptions = {}) {
    this.path = opts.path ?? socketPath()
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.baseMs = opts.reconnectBaseMs ?? 1_000
    this.maxMs = opts.reconnectMaxMs ?? 30_000
    this.retryAttempts = opts.retryAttempts ?? 2
    this.retryDelayMs = opts.retryDelayMs ?? 250
    this.onUnreachable = opts.onUnreachable ?? null
  }

  /**
   * One request to the sidecar.
   *
   * A socket that does not answer is retried: the sidecar may be restarting,
   * or its socket file may have been re-created a moment ago. Every attempt
   * re-dials the path, so the adapter recovers on its own once the sidecar is
   * back. A protocol error is not retried: the sidecar answered.
   */
  private async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) {
      throw new Error("adapter closed")
    }
    const attempts = this.retryAttempts + 1
    let last: unknown
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        if (!this.req) {
          this.req = new Conn(this.path, this.timeoutMs)
          this.conns.add(this.req)
        }
        return await this.req.call(method, params)
      } catch (e) {
        last = e
        if (!isUnreachable(e)) throw e
        // The connection is gone: drop it so the next attempt re-dials the path.
        this.dropRequestConn()
        if (attempt < attempts - 1) {
          await sleep(this.retryDelayMs * (attempt + 1))
        }
      }
    }
    throw last instanceof Error ? last : new Error(String(last))
  }

  private dropRequestConn(): void {
    const conn = this.req
    this.req = null
    if (!conn) return
    this.conns.delete(conn)
    conn.close()
  }

  async status(): Promise<NetworkStatus> {
    const r = (await this.request("status")) as {
      connected?: boolean
      send_allowed?: boolean
      logged_out?: boolean
      paired?: boolean
    }
    const allowed = r.send_allowed === true
    const out: NetworkStatus = {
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
    // Paired is a different fact from connected: the store holds a linked
    // device, but the link may be down right now. A sidecar that does not
    // report it leaves the fact unknown, not false.
    if (typeof r.paired === "boolean") out.paired = r.paired
    return out
  }

  /** The sidecar's `health` method; an older sidecar without it is described from `status`. */
  async health(): Promise<NetHealth> {
    try {
      const parsed = parseSidecarHealth(await this.request("health"))
      if (parsed) return parsed
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!/unknown method|unknown_method|not found/i.test(msg)) throw e
    }
    const st = await this.status()
    return healthFromStatus(st.connected, Math.floor(Date.now() / 1000))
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
        const conn = new Conn(this.path, this.timeoutMs)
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
        } catch (e) {
          // connect or subscribe failed; fall through to backoff
          if (isUnreachable(e) && this.onUnreachable) {
            try {
              await this.onUnreachable(e instanceof Error ? e : new Error(String(e)))
            } catch {
              // the hook is best effort: the loop keeps retrying anyway
            }
          }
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
