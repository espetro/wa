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
import { healthFromStatus, parseSidecarHealth, type NetHealth } from "../health.ts"
import type {
  ChatSummary,
  NetCommunity,
  NetCommunityGroup,
  NetCommunityInfo,
  NetEvent,
  NetGroup,
  NetGroupInfo,
  NetMessage,
  NetParticipant,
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

/**
 * The sidecar did not answer: it published no endpoint, or nothing listens
 * on the endpoint it published. A protocol error is not this: the sidecar
 * answered and said no.
 */
export class SidecarUnreachableError extends Error {
  readonly unreachable = true
  constructor(message: string) {
    super(message)
    this.name = "SidecarUnreachableError"
  }
}

/** True when the error means "the sidecar did not answer". */
export function isUnreachable(e: unknown): boolean {
  if (e instanceof SidecarUnreachableError) return true
  if (!(e instanceof Error)) return false
  const msg = e.message
  return msg.startsWith("connect ") || msg.includes("has published no endpoint") || msg.includes("does not hold a usable endpoint")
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
  /** Extra attempts when the sidecar does not answer; default 2. */
  retryAttempts?: number
  /** Delay between those attempts; default 250ms. */
  retryDelayMs?: number
  /**
   * Called when a connection attempt finds no sidecar on the published
   * endpoint. The hub uses it to start a sidecar again when the one it had
   * is gone.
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
  community_jid?: string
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
  revoked?: boolean
}

interface WireGroup {
  jid?: string
  name?: string
  topic?: string
  owner?: string
  created_at?: number
  updated_at?: number
  participant_count?: number
  community_jid?: string
  is_community?: boolean
}

interface WireParticipant {
  group?: string
  contact?: string
  role?: string
  added_at?: number
  name?: string
}

interface WireCommunity {
  jid?: string
  name?: string
  owner?: string
  created_at?: number
  group_count?: number
}

interface WireCommunityGroup {
  community?: string
  group?: string
  name?: string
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

const SUBSCRIBE_EVENTS = ["message", "mention", "reaction", "chats", "messages_deleted"]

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
    communityJid: c.community_jid ?? "",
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
  if (m.revoked === true) {
    out.revoked = true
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
  if (ev === "messages_deleted") {
    const raw = (msg.messages ?? {}) as { chat?: string; ids?: unknown; mode?: string }
    const ids = Array.isArray(raw.ids) ? raw.ids.filter((id): id is string => typeof id === "string") : []
    const mode = raw.mode === "everyone" ? "everyone" : "me"
    return { type: "messages_deleted", chat: raw.chat ?? "", ids, mode }
  }
  if (ev === "chats") {
    return { type: "chats" }
  }
  return null // reminder and anything unknown: no NetEvent equivalent
}

function toNetGroup(g: WireGroup): NetGroup {
  // Every property of the literal is set in one piece, in the order the
  // NetGroup interface lists, so the key order is the same under Node and
  // native.
  return {
    jid: g.jid ?? "",
    name: g.name ?? "",
    topic: g.topic ?? "",
    owner: g.owner ?? "",
    createdAt: g.created_at ?? 0,
    updatedAt: g.updated_at ?? 0,
    participantCount: g.participant_count ?? 0,
    communityJid: g.community_jid ?? "",
    isCommunity: g.is_community === true,
  }
}

function toNetParticipant(p: WireParticipant): NetParticipant {
  return {
    group: p.group ?? "",
    contact: p.contact ?? "",
    role: p.role ?? "",
    addedAt: p.added_at ?? 0,
    name: p.name ?? "",
  }
}

function toNetCommunity(c: WireCommunity): NetCommunity {
  return {
    jid: c.jid ?? "",
    name: c.name ?? "",
    owner: c.owner ?? "",
    createdAt: c.created_at ?? 0,
    groupCount: c.group_count ?? 0,
  }
}

function toNetCommunityGroup(g: WireCommunityGroup): NetCommunityGroup {
  return {
    community: g.community ?? "",
    group: g.group ?? "",
    name: g.name ?? "",
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
  private retryAttempts: number
  private retryDelayMs: number
  private onUnreachable: ((error: Error) => void | Promise<void>) | null

  constructor(opts: WaSidecarOptions = {}) {
    this.path = opts.path ?? socketPath()
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.baseMs = opts.reconnectBaseMs ?? 1_000
    this.maxMs = opts.reconnectMaxMs ?? 30_000
    this.endpointOverride = opts.endpoint
    this.retryAttempts = opts.retryAttempts ?? 2
    this.retryDelayMs = opts.retryDelayMs ?? 250
    this.onUnreachable = opts.onUnreachable ?? null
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
        throw new SidecarUnreachableError(
          `the sidecar has published no endpoint; ${this.path} is missing. Start the daemon with: wa daemon start`,
        )
      }
      if (file.kind === "unreadable") {
        throw new SidecarUnreachableError(
          `the sidecar endpoint file ${this.path} cannot be read: ${file.reason}. Run: wa doctor`,
        )
      }
      // The file is there and holds an endpoint, but the address could not be
      // read: the port is not usable.
      throw new SidecarUnreachableError(
        `the sidecar endpoint file ${this.path} does not hold a usable endpoint. Repair it with: wa daemon stop && wa daemon start`,
      )
    }
    return { kind: "tcp", host: addr.host, port: addr.port, token: addr.token }
  }

  /**
   * One request to the sidecar.
   *
   * An endpoint that does not answer is retried: the sidecar may be
   * restarting, or it may publish its endpoint a moment later. Every attempt
   * resolves the endpoint again, so the adapter recovers on its own once the
   * sidecar is back. A protocol error is not retried: the sidecar answered.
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
          this.req = new Conn(() => this.endpoint(), this.timeoutMs)
          this.conns.add(this.req)
        }
        return await this.req.call(method, params)
      } catch (e) {
        last = e
        if (!isUnreachable(e)) throw e
        // The connection is gone: drop it so the next attempt re-dials.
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

  async archiveChat(chat: string, archive: boolean): Promise<void> {
    await this.request("archive", { chat, archive })
  }

  async pinChat(chat: string, pinned: boolean): Promise<void> {
    await this.request("pin_chat", { chat, pinned })
  }

  async deleteMessages(chat: string, ids: string[], mode: "me" | "everyone"): Promise<unknown> {
    const method = mode === "everyone" ? "delete_for_everyone" : "delete_for_me"
    return this.request(method, { chat, ids })
  }

  async refresh(opts: { chats?: number; messagesPerChat?: number; wait?: boolean } = {}): Promise<unknown> {
    const params: Record<string, unknown> = { wait: opts.wait !== false }
    if (opts.chats !== undefined) params.chats = opts.chats
    if (opts.messagesPerChat !== undefined) params.messages_per_chat = opts.messagesPerChat
    return this.request("refresh", params)
  }

  async backfill(chat: string, opts: { count?: number; wait?: boolean } = {}): Promise<unknown> {
    const params: Record<string, unknown> = { chat, wait: opts.wait !== false }
    if (opts.count !== undefined) params.count = opts.count
    return this.request("backfill", params)
  }

  async groups(opts: { limit?: number } = {}): Promise<NetGroup[]> {
    const params: Record<string, unknown> = {}
    if (opts.limit !== undefined) {
      params.limit = opts.limit
    }
    const rows = (await this.request("groups", params)) as WireGroup[] | null
    return (rows ?? []).map(toNetGroup)
  }

  async groupInfo(chat: string): Promise<NetGroupInfo> {
    const raw = (await this.request("group.info", { group: chat })) as {
      group?: WireGroup
      participants?: WireParticipant[]
    } | null
    const g = raw?.group ?? {}
    const parts = raw?.participants ?? []
    return {
      group: toNetGroup(g),
      participants: parts.map(toNetParticipant),
    }
  }

  async groupParticipants(chat: string): Promise<NetParticipant[]> {
    const rows = (await this.request("group.participants", { group: chat })) as WireParticipant[] | null
    return (rows ?? []).map(toNetParticipant)
  }

  async communities(opts: { limit?: number } = {}): Promise<NetCommunity[]> {
    const params: Record<string, unknown> = {}
    if (opts.limit !== undefined) {
      params.limit = opts.limit
    }
    const rows = (await this.request("communities", params)) as WireCommunity[] | null
    return (rows ?? []).map(toNetCommunity)
  }

  async communityInfo(community: string): Promise<NetCommunityInfo> {
    const raw = (await this.request("community.info", { community })) as {
      community?: WireCommunity
      groups?: WireCommunityGroup[]
    } | null
    const groups = raw?.groups ?? []
    return {
      community: toNetCommunity(raw?.community ?? {}),
      groups: groups.map(toNetCommunityGroup),
    }
  }

  async sync(): Promise<unknown> {
    return this.request("sync")
  }

  async snapshotExport(opts: { out?: string } = {}): Promise<unknown> {
    const params: Record<string, unknown> = {}
    if (opts.out !== undefined) params.out = opts.out
    return this.request("snapshot.export", params)
  }

  async snapshotImport(opts: { dir?: string } = {}): Promise<unknown> {
    const params: Record<string, unknown> = {}
    if (opts.dir !== undefined) params.dir = opts.dir
    return this.request("snapshot.import", params)
  }

  async authState(): Promise<unknown> {
    return this.request("auth.state")
  }

  async authLogin(mode: "qr" | "code", phone?: string): Promise<unknown> {
    const params: Record<string, unknown> = { mode }
    if (phone !== undefined) params.phone = phone
    return this.request("auth.login", params)
  }

  async authLogout(): Promise<unknown> {
    return this.request("auth.logout")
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
