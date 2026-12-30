// Sandbox sidecar: a stateful emulator of the wa-sidecar NDJSON protocol for
// e2e tests. It serves the same methods, the same envelope, the same endpoint
// file and the same event lines as the real Go sidecar, backed by a fixture
// instead of WhatsApp.
//
// What it emulates: a linked, connected device with a populated store —
// chats, messages, the directory, send/reply, read state, archive, health,
// auth state, snapshots. What it does not: the WhatsApp protocol itself
// (pairing against real servers, live message sync, media upload).
//
// State is durable: every mutation is appended to a JSONL journal and replayed
// on start, so a sandbox restart keeps what tests did to it. `sandbox.reset`
// reloads the fixture and truncates the journal; `sandbox.snapshot` /
// `sandbox.restore` push and pop in-memory copies for rollback.
//
// `sandbox.*` methods are control plane for the test driver only; the hub
// never sends them.

import { createServer, type Server, type Socket } from "node:net"
import type { AddressInfo } from "node:net"
import { randomBytes } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

// ---------- fixture / state shapes (stored-row form, like the meta DB) ----------

export interface SandboxConversation {
  jid: string
  name?: string
  last_msg_time?: number
  preview?: string
  unread?: number
  is_pinned?: number | boolean
  is_archived?: number | boolean
  muted_until?: number
  mentioned?: number | boolean
}

export interface SandboxMessage {
  id: string
  chat_id: string
  contact_id?: string
  contact_name?: string
  contact_short?: string
  timestamp: number
  from_me?: boolean | number
  forwarded?: boolean | number
  text?: string
  media_type?: string
  quoted_id?: string
  quoted_sender?: string
  quoted_text?: string
}

export interface SandboxContact {
  id: string
  name?: string
  short_name?: string
  phone?: string
  profile?: string
  status?: string
  avatar?: string
  is_my_contact?: number | boolean
  is_blocked?: number | boolean
  updated_at?: number
}

export interface SandboxGroup {
  jid: string
  name?: string
  topic?: string
  owner?: string
  created_at?: number
  updated_at?: number
  participant_count?: number
  community_jid?: string
  is_community?: number | boolean
}

export interface SandboxParticipant {
  group_jid: string
  contact_id: string
  role?: string
  added_at?: number
}

export interface SandboxCommunity {
  jid: string
  name?: string
  owner?: string
  created_at?: number
  group_count?: number
}

export interface SandboxCommunityMember {
  community_jid: string
  group_jid: string
}

export interface SandboxReaction {
  msg_id: string
  sender: string
  emoji: string
  timestamp: number
}

export interface SandboxFixture {
  /** Own linked-device phone (digits only) and push name. */
  phone?: string
  pushName?: string
  /** Start unlinked when true (pairing flows). Default: linked. */
  unlinked?: boolean
  conversations?: SandboxConversation[]
  messages?: SandboxMessage[]
  contacts?: SandboxContact[]
  groups?: SandboxGroup[]
  participants?: SandboxParticipant[]
  communities?: SandboxCommunity[]
  communityMembers?: SandboxCommunityMember[]
  reactions?: SandboxReaction[]
}

interface SandboxState {
  linked: boolean
  loggedOut: boolean
  connected: boolean
  pair: { active: boolean; mode: string; qr: string; code: string; error: string }
  conversations: SandboxConversation[]
  messages: SandboxMessage[]
  contacts: SandboxContact[]
  groups: SandboxGroup[]
  participants: SandboxParticipant[]
  communities: SandboxCommunity[]
  communityMembers: SandboxCommunityMember[]
  reactions: SandboxReaction[]
}

interface JournalOp {
  op: string
  [k: string]: unknown
}

export interface SandboxRequest {
  conn: number
  id: number
  method: string
  params: Record<string, unknown>
  at: number
}

const nowS = () => Math.floor(Date.now() / 1000)
const truthy = (v: unknown) => v === true || v === 1 || v === "1"

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

// ---------- wire conversion (mirrors store.go / directory.go) ----------

function stateFromFixture(fx: SandboxFixture): SandboxState {
  return {
    linked: !fx.unlinked,
    loggedOut: false,
    connected: true,
    pair: { active: false, mode: "", qr: "", code: "", error: "" },
    conversations: clone(fx.conversations ?? []),
    messages: clone(fx.messages ?? []),
    contacts: clone(fx.contacts ?? []),
    groups: clone(fx.groups ?? []),
    participants: clone(fx.participants ?? []),
    communities: clone(fx.communities ?? []),
    communityMembers: clone(fx.communityMembers ?? []),
    reactions: clone(fx.reactions ?? []),
  }
}

function convName(st: SandboxState, jid: string): string {
  const conv = st.conversations.find((c) => c.jid === jid)
  if (conv?.name) return conv.name
  const group = st.groups.find((g) => g.jid === jid)
  if (group?.name) return group.name
  const contact = st.contacts.find((c) => c.id === jid)
  if (contact?.name) return contact.name
  if (contact?.short_name) return contact.short_name
  return jid
}

function senderName(st: SandboxState, contactId: string): string {
  if (!contactId) return "You"
  const c = st.contacts.find((x) => x.id === contactId)
  return c?.short_name || c?.name || contactId
}

function msgWire(st: SandboxState, m: SandboxMessage) {
  return {
    id: m.id,
    chat: m.chat_id,
    chat_name: convName(st, m.chat_id),
    sender: m.from_me ? "" : (m.contact_id ?? ""),
    sender_name: m.from_me ? "You" : senderName(st, m.contact_id ?? ""),
    from_me: truthy(m.from_me),
    time: m.timestamp,
    text: m.text ?? "",
    ...(m.media_type ? { media: m.media_type } : {}),
    ...(m.quoted_id ? { reply_to: m.quoted_id } : {}),
  }
}

function chatWire(st: SandboxState, c: SandboxConversation) {
  const group = st.groups.find((g) => g.jid === c.jid)
  return {
    chat: c.jid,
    name: c.name || convName(st, c.jid),
    group: c.jid.endsWith("@g.us"),
    unread: c.unread ?? 0,
    mentioned: truthy(c.mentioned),
    pinned: truthy(c.is_pinned),
    archived: truthy(c.is_archived),
    last_time: c.last_msg_time ?? 0,
    preview: c.preview ?? "",
    ...(group?.community_jid ? { community_jid: group.community_jid } : {}),
  }
}

// ---------- the server ----------

export class SandboxSidecar {
  readonly path: string
  readonly journalPath: string
  readonly requests: SandboxRequest[] = []

  private fixture: SandboxFixture
  private state: SandboxState
  private journal: JournalOp[] = []
  private snapshots: SandboxState[] = []
  private seq = 0
  private server: Server | null = null
  private sockets = new Set<Socket>()
  private subscribers = new Set<Socket>()
  private connSeq = 0
  private listening: Promise<void> | null = null
  private token = ""

  constructor(opts: { path: string; fixture: SandboxFixture | string }) {
    this.path = opts.path
    this.journalPath = join(dirname(opts.path), "sandbox.journal.jsonl")
    this.fixture = typeof opts.fixture === "string"
      ? (JSON.parse(readFileSync(opts.fixture, "utf8")) as SandboxFixture)
      : opts.fixture
    this.state = stateFromFixture(this.fixture)
    this.replay()
  }

  // ----- durability: journal replay -----

  private replay(): void {
    if (!existsSync(this.journalPath)) return
    for (const line of readFileSync(this.journalPath, "utf8").split("\n")) {
      if (!line.trim()) continue
      try {
        this.applyOp(JSON.parse(line) as JournalOp, false)
      } catch {
        // a corrupt journal line is skipped, not fatal
      }
    }
  }

  private journalOp(op: JournalOp): void {
    this.journal.push(op)
    try {
      appendFileSync(this.journalPath, JSON.stringify(op) + "\n", { mode: 0o600 })
    } catch {
      // best effort: durability is a convenience for tests
    }
  }

  private applyOp(op: JournalOp, record = true): void {
    if (record) this.journalOp(op)
    const st = this.state
    switch (op.op) {
      case "send":
      case "reply":
      case "inject_message": {
        const fromMe = op.op !== "inject_message"
        st.messages.push({
          id: String(op.id),
          chat_id: String(op.chat),
          contact_id: fromMe ? "" : String(op.sender ?? ""),
          contact_name: fromMe ? "You" : String(op.sender_name ?? ""),
          contact_short: fromMe ? "You" : String(op.sender_name ?? ""),
          timestamp: Number(op.timestamp),
          from_me: fromMe,
          text: String(op.text ?? ""),
          media_type: op.media ? String(op.media) : "",
          quoted_id: op.reply_to ? String(op.reply_to) : "",
        })
        this.touchConversation(String(op.chat), String(op.text ?? ""), Number(op.timestamp), fromMe, !!op.mention)
        if (op.op === "inject_message") this.emitInjectEvents(op)
        break
      }
      case "inject_reaction": {
        st.reactions.push({
          msg_id: String(op.message_id),
          sender: String(op.sender ?? ""),
          emoji: String(op.emoji ?? ""),
          timestamp: Number(op.timestamp ?? nowS()),
        })
        break
      }
      case "mark_read":
      case "mark_unread": {
        const conv = st.conversations.find((c) => c.jid === op.chat)
        if (conv) {
          conv.unread = op.op === "mark_read" ? 0 : 1
          if (op.op === "mark_read") conv.mentioned = 0
        }
        break
      }
      case "archive": {
        const conv = st.conversations.find((c) => c.jid === op.chat)
        if (conv) conv.is_archived = op.archive === false ? 0 : 1
        break
      }
      case "logout": {
        st.linked = false
        st.loggedOut = true
        st.pair = { active: false, mode: "", qr: "", code: "", error: "" }
        break
      }
      case "link": {
        st.linked = true
        st.loggedOut = false
        st.pair = { active: false, mode: "", qr: "", code: "", error: "" }
        break
      }
      case "import": {
        this.importBundle(join(String(op.dir), "snapshot.json"))
        break
      }
      default:
        break
    }
  }

  private touchConversation(jid: string, text: string, ts: number, fromMe: boolean, mention: boolean): void {
    let conv = this.state.conversations.find((c) => c.jid === jid)
    if (!conv) {
      conv = { jid, name: "", last_msg_time: 0, preview: "", unread: 0, is_pinned: 0, is_archived: 0, mentioned: 0 }
      this.state.conversations.push(conv)
    }
    conv.last_msg_time = Math.max(conv.last_msg_time ?? 0, ts)
    conv.preview = text
    if (!fromMe) {
      conv.unread = (conv.unread ?? 0) + 1
      if (mention) conv.mentioned = 1
    }
  }

  // ----- endpoint file + lifecycle -----

  start(): Promise<void> {
    if (this.listening) return this.listening
    this.listening = new Promise<void>((resolve, reject) => {
      const server = createServer((sock) => this.serve(sock))
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo
        this.token = randomBytes(16).toString("hex")
        mkdirSync(dirname(this.path), { recursive: true })
        writeFileSync(this.path, `host=127.0.0.1\nport=${address.port}\ntoken=${this.token}\n`, { mode: 0o600 })
        this.server = server
        resolve()
      })
    })
    return this.listening
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) sock.destroy()
    this.sockets.clear()
    this.subscribers.clear()
    const server = this.server
    this.server = null
    this.listening = null
    if (server) await new Promise<void>((r) => server.close(() => r()))
    try {
      rmSync(this.path, { force: true })
    } catch {
      // best effort
    }
  }

  // ----- control plane (sandbox.* methods, also callable in-process) -----

  /** Simulate an inbound message: stored, unread bumped, events emitted. */
  injectMessage(p: Record<string, unknown>): Record<string, unknown> {
    const chat = String(p.chat ?? "")
    if (!chat) throw new Error(`inject needs "chat"`)
    const op: JournalOp = {
      op: "inject_message",
      id: `SBX-IN-${++this.seq}-${nowS()}`,
      chat,
      sender: p.sender ?? "",
      sender_name: p.sender_name ?? "",
      text: p.text ?? "",
      media: p.media,
      reply_to: p.reply_to,
      mention: !!p.mention,
      timestamp: typeof p.at === "number" ? p.at : nowS(),
    }
    this.applyOp(op)
    return { id: op.id, timestamp: op.timestamp }
  }

  injectReaction(p: Record<string, unknown>): Record<string, unknown> {
    const messageId = String(p.message_id ?? "")
    const chat = String(p.chat ?? "")
    if (!messageId) throw new Error(`inject_reaction needs "message_id"`)
    const op: JournalOp = {
      op: "inject_reaction",
      message_id: messageId,
      chat,
      sender: p.sender ?? "",
      emoji: String(p.emoji ?? ""),
      timestamp: nowS(),
    }
    this.applyOp(op)
    const msg = this.state.messages.find((m) => m.id === messageId)
    this.emit({
      event: "reaction",
      reaction: {
        chat: chat || msg?.chat_id || "",
        chat_name: convName(this.state, chat || msg?.chat_id || ""),
        message_id: messageId,
        sender: String(p.sender ?? ""),
        sender_name: senderName(this.state, String(p.sender ?? "")),
        emoji: String(p.emoji ?? ""),
        from_me: false,
      },
    })
    return { ok: true }
  }

  /** Push an in-memory copy of the whole state; `restore` pops the last one. */
  snapshot(): number {
    this.snapshots.push(clone(this.state))
    return this.snapshots.length
  }

  restore(): boolean {
    const prev = this.snapshots.pop()
    if (!prev) return false
    this.state = prev
    return true
  }

  /** Reload the fixture, truncate the journal, drop snapshots and the request log stays. */
  reset(): void {
    this.state = stateFromFixture(this.fixture)
    this.snapshots = []
    this.seq = 0
    try {
      rmSync(this.journalPath, { force: true })
    } catch {
      // best effort
    }
  }

  /** Complete a pending pairing: the device becomes linked. */
  pairComplete(): void {
    this.applyOp({ op: "link" })
  }

  /** Destroy every client connection (daemon restart / network drop). */
  drop(): void {
    for (const sock of this.sockets) sock.destroy()
    this.sockets.clear()
    this.subscribers.clear()
  }

  stateSnapshot(): SandboxState {
    return clone(this.state)
  }

  /**
   * Drive the emulator from the test harness, bypassing the socket protocol.
   * `sandbox.*` methods only; the protocol methods are reachable over the
   * wire like any client would send them.
   */
  call(method: string, params: Record<string, unknown> = {}): unknown {
    if (method === "subscribe" || method === "shutdown") {
      throw new Error(`sandbox.call does not serve "${method}"`)
    }
    return this.dispatch(method, params)
  }

  // ----- protocol -----

  private serve(sock: Socket) {
    const connId = ++this.connSeq
    this.sockets.add(sock)
    sock.setEncoding("utf8")
    let buf = ""
    let handshakeDone = false
    sock.on("data", (chunk: string) => {
      buf += chunk
      let nl = buf.indexOf("\n")
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!handshakeDone) {
          handshakeDone = true
          if (line.trim() !== `token ${this.token}`) {
            sock.write("denied\n")
            sock.destroy()
            return
          }
          sock.write("ok\n")
        } else if (line.trim()) {
          void this.handle(connId, sock, line)
        }
        nl = buf.indexOf("\n")
      }
    })
    const drop = () => {
      this.sockets.delete(sock)
      this.subscribers.delete(sock)
    }
    sock.on("close", drop)
    sock.on("error", drop)
  }

  private write(sock: Socket, msg: Record<string, unknown>) {
    sock.write(JSON.stringify(msg) + "\n")
  }

  private emit(ev: Record<string, unknown>) {
    const line = JSON.stringify(ev) + "\n"
    for (const sock of this.subscribers) sock.write(line)
  }

  private emitInjectEvents(op: JournalOp) {
    const msg = this.state.messages.find((m) => m.id === op.id)
    if (!msg) return
    const wire = msgWire(this.state, msg)
    this.emit({ event: "message", message: wire })
    if (op.mention) this.emit({ event: "mention", message: wire })
  }

  private async handle(connId: number, sock: Socket, line: string) {
    let req: { id?: number; method?: string; params?: Record<string, unknown> }
    try {
      req = JSON.parse(line) as typeof req
    } catch {
      this.write(sock, { error: "not JSON" })
      return
    }
    const method = typeof req.method === "string" ? req.method : ""
    const params = (req.params ?? {}) as Record<string, unknown>
    const id = typeof req.id === "number" ? req.id : 0
    this.requests.push({ conn: connId, id, method, params, at: Date.now() })
    if (this.requests.length > 2000) this.requests.splice(0, this.requests.length - 2000)
    try {
      if (method === "subscribe") {
        this.subscribers.add(sock)
        this.write(sock, { id, result: "subscribed" })
        return
      }
      const out = this.dispatch(method, params)
      this.write(sock, { id, result: out ?? null })
    } catch (e) {
      this.write(sock, { id, error: e instanceof Error ? e.message : String(e) })
    }
  }

  private intParam(p: Record<string, unknown>, key: string): number {
    const v = p[key]
    return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0
  }

  private strParam(p: Record<string, unknown>, key: string): string {
    const v = p[key]
    return typeof v === "string" ? v : ""
  }

  private dispatch(method: string, p: Record<string, unknown>): unknown {
    const st = this.state
    switch (method) {
      case "status":
        return {
          connected: st.connected,
          send_allowed: st.linked && !st.loggedOut,
          logged_out: st.loggedOut,
          paired: st.linked,
          version: "sandbox-1.0",
          offline: false,
        }
      case "health":
        return {
          health: {
            state: !st.linked ? "logged_out" : st.connected ? "ready" : "reconnecting",
            connected: st.connected,
            logged_in: st.linked && !st.loggedOut,
            since: nowS() - 3600,
            now: nowS(),
            ...(st.linked
              ? { account: { jid: `${this.fixture.phone ?? "15550000000"}@s.whatsapp.net`, push_name: this.fixture.pushName ?? "" } }
              : {}),
            reconnect: { active: false, attempt: 0 },
            sync: { offline_pending: 0, offline_done: true, history_chunks: 0 },
            warnings: st.loggedOut ? ["logged_out"] : [],
          },
          send_allowed: st.linked && !st.loggedOut,
        }
      case "chats": {
        const limit = this.intParam(p, "limit")
        const rows = [...st.conversations].sort((a, b) => {
          const ap = truthy(a.is_pinned) ? 1 : 0
          const bp = truthy(b.is_pinned) ? 1 : 0
          if (ap !== bp) return bp - ap
          return (b.last_msg_time ?? 0) - (a.last_msg_time ?? 0)
        })
        const out = rows.map((c) => chatWire(st, c))
        return limit > 0 ? out.slice(0, limit) : out
      }
      case "messages": {
        const chat = this.strParam(p, "chat")
        if (!chat) throw new Error(`messages needs "chat"`)
        let limit = this.intParam(p, "limit")
        if (limit <= 0) limit = 50
        if (limit > 1000) limit = 1000
        let before = this.intParam(p, "before")
        if (before <= 0) before = 2 ** 62
        const rows = st.messages
          .filter((m) => m.chat_id === chat && m.timestamp < before)
          .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
          .slice(0, limit)
          .reverse()
        return rows.map((m) => msgWire(st, m))
      }
      case "search": {
        const query = this.strParam(p, "query")
        if (!query) throw new Error(`search needs "query"`)
        const chat = this.strParam(p, "chat")
        let limit = this.intParam(p, "limit")
        if (limit <= 0) limit = 50
        const words = query.toLowerCase().split(/\s+/).filter(Boolean)
        const rows = st.messages
          .filter((m) => {
            if (chat && m.chat_id !== chat) return false
            const text = (m.text ?? "").toLowerCase()
            return words.every((w) => text.includes(w))
          })
          .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
          .slice(0, limit)
        return rows.map((m) => msgWire(st, m))
      }
      case "send":
      case "reply": {
        if (st.loggedOut) throw new Error("logged out of WhatsApp; run `wa pair` to re-link")
        if (!st.connected) throw new Error("not connected to WhatsApp")
        const chat = this.strParam(p, "chat")
        const text = this.strParam(p, "text")
        const replyTo = this.strParam(p, "reply_to")
        if (!chat || !text) throw new Error("send needs chat and text")
        if (method === "reply" && !replyTo) throw new Error(`reply needs "reply_to"`)
        const id = `SBX-${nowS()}-${++this.seq}`
        const ts = nowS()
        this.applyOp({
          op: method,
          id,
          chat,
          text,
          reply_to: replyTo || undefined,
          timestamp: ts,
        })
        return { id, timestamp: ts }
      }
      case "mark_read":
      case "mark_unread": {
        const chat = this.strParam(p, "chat")
        if (!chat) throw new Error(`${method === "mark_read" ? "mark_read" : "mark_unread"} needs chat`)
        this.applyOp({ op: method, chat })
        return "ok"
      }
      case "archive": {
        const chat = this.strParam(p, "chat")
        if (!chat) throw new Error(`archive needs chat`)
        const archive = p.archive === undefined ? true : !!p.archive
        this.applyOp({ op: "archive", chat, archive })
        return "ok"
      }
      case "contacts": {
        const limit = this.intParam(p, "limit")
        const rows = [...st.contacts].sort(
          (a, b) => (a.name ?? "").toLowerCase().localeCompare((b.name ?? "").toLowerCase()) || a.id.localeCompare(b.id),
        )
        const out = rows.map((c) => ({
          id: c.id,
          name: c.name ?? "",
          short_name: c.short_name,
          phone: c.phone,
          profile: c.profile,
          status: c.status,
          avatar: c.avatar,
          is_contact: truthy(c.is_my_contact),
          is_blocked: truthy(c.is_blocked),
          updated_at: c.updated_at ?? 0,
        }))
        return limit > 0 ? out.slice(0, limit) : out
      }
      case "groups": {
        const limit = this.intParam(p, "limit")
        const rows = [...st.groups].sort(
          (a, b) => (a.name ?? "").toLowerCase().localeCompare((b.name ?? "").toLowerCase()) || a.jid.localeCompare(b.jid),
        )
        const out = rows.map((g) => ({
          jid: g.jid,
          name: g.name ?? "",
          topic: g.topic,
          owner: g.owner,
          created_at: g.created_at ?? 0,
          updated_at: g.updated_at ?? 0,
          participant_count: g.participant_count ?? 0,
          community_jid: g.community_jid,
          is_community: truthy(g.is_community),
        }))
        return limit > 0 ? out.slice(0, limit) : out
      }
      case "group.participants": {
        const group = this.strParam(p, "group")
        const rows = st.participants
          .filter((x) => x.group_jid === group)
          .map((x) => ({
            group: x.group_jid,
            contact: x.contact_id,
            role: x.role,
            added_at: x.added_at ?? 0,
            name: senderName(st, x.contact_id),
          }))
          .sort((a, b) => (a.name ?? "").toLowerCase().localeCompare((b.name ?? "").toLowerCase()) || a.contact.localeCompare(b.contact))
        return rows
      }
      case "group.info": {
        const group = this.strParam(p, "group")
        const g = st.groups.find((x) => x.jid === group) ?? { jid: group, name: "" }
        const parts = st.participants
          .filter((x) => x.group_jid === group)
          .map((x) => ({
            group: x.group_jid,
            contact: x.contact_id,
            role: x.role,
            added_at: x.added_at ?? 0,
            name: senderName(st, x.contact_id),
          }))
        return {
          group: {
            jid: g.jid,
            name: g.name || convName(st, group),
            topic: g.topic,
            owner: g.owner,
            created_at: g.created_at ?? 0,
            updated_at: g.updated_at ?? 0,
            participant_count: g.participant_count || parts.length,
            community_jid: g.community_jid,
            is_community: truthy(g.is_community),
          },
          participants: parts,
        }
      }
      case "communities": {
        const limit = this.intParam(p, "limit")
        const rows = [...st.communities].sort(
          (a, b) => (a.name ?? "").toLowerCase().localeCompare((b.name ?? "").toLowerCase()) || a.jid.localeCompare(b.jid),
        )
        const out = rows.map((c) => ({
          jid: c.jid,
          name: c.name ?? "",
          owner: c.owner,
          created_at: c.created_at ?? 0,
          group_count: c.group_count ?? st.communityMembers.filter((m) => m.community_jid === c.jid).length,
        }))
        return limit > 0 ? out.slice(0, limit) : out
      }
      case "community.info": {
        const community = this.strParam(p, "community")
        const c = st.communities.find((x) => x.jid === community) ?? { jid: community, name: "" }
        const groups = st.communityMembers
          .filter((m) => m.community_jid === community)
          .map((m) => ({
            community: m.community_jid,
            group: m.group_jid,
            name: st.groups.find((g) => g.jid === m.group_jid)?.name || convName(st, m.group_jid),
          }))
        return {
          community: {
            jid: c.jid,
            name: c.name ?? "",
            owner: c.owner,
            created_at: c.created_at ?? 0,
            group_count: c.group_count ?? groups.length,
          },
          groups,
        }
      }
      case "snapshot.export": {
        const out = this.strParam(p, "out")
        if (!out) throw new Error(`snapshot.export needs "out"`)
        mkdirSync(out, { recursive: true })
        const bundle = {
          conversations: st.conversations.map((c) => chatWire(st, c)),
          messages: st.messages.map((m) => msgWire(st, m)),
          reactions: st.reactions.map((r) => ({ ...r })),
          contacts: st.contacts,
          groups: st.groups,
          participants: st.participants,
          communities: st.communities,
        }
        writeFileSync(join(out, "snapshot.json"), JSON.stringify(bundle, null, 2), { mode: 0o600 })
        return { out, conversations: bundle.conversations.length, messages: bundle.messages.length }
      }
      case "snapshot.import": {
        const dir = this.strParam(p, "dir")
        if (!dir) throw new Error(`snapshot.import needs "dir"`)
        this.applyOp({ op: "import", dir })
        return { dir, imported: true }
      }
      case "auth.state":
        return this.authView()
      case "auth.login": {
        if (st.linked) return this.authView()
        const mode = this.strParam(p, "mode") === "code" ? "code" : "qr"
        if (mode === "code" && !this.strParam(p, "phone")) {
          throw new Error("code pairing needs the phone number; run `wa pair --phone`")
        }
        st.pair = {
          active: true,
          mode,
          qr: mode === "qr" ? `sandbox-qr-${randomBytes(4).toString("hex")}` : "",
          code: mode === "code" ? `${Math.floor(100000 + Math.random() * 900000)}` : "",
          error: "",
        }
        return this.authView()
      }
      case "auth.logout": {
        if (!st.linked) return this.authView()
        this.applyOp({ op: "logout" })
        return this.authView()
      }
      case "pair":
        throw new Error("use `wa-sidecar pair` for pairing")
      case "shutdown":
        setImmediate(() => void this.stop())
        return "ok"
      // ----- sandbox control plane -----
      case "sandbox.inject":
        return this.injectMessage(p)
      case "sandbox.inject_reaction":
        return this.injectReaction(p)
      case "sandbox.snapshot":
        return { depth: this.snapshot() }
      case "sandbox.restore":
        return { restored: this.restore() }
      case "sandbox.reset":
        this.reset()
        return "ok"
      case "sandbox.pair_complete":
        this.pairComplete()
        return this.authView()
      case "sandbox.link":
        this.applyOp({ op: "link" })
        return this.authView()
      case "sandbox.drop":
        this.drop()
        return "ok"
      case "sandbox.state":
        return this.stateSnapshot()
      case "sandbox.requests":
        return this.requests.slice(-200)
      default:
        throw new Error(`unknown method ${method}`)
    }
  }

  private authView(): Record<string, unknown> {
    const st = this.state
    if (st.linked) {
      return {
        state: "linked",
        phone: this.fixture.phone ? `${this.fixture.phone}@s.whatsapp.net` : undefined,
      }
    }
    if (st.pair.active) {
      return {
        state: "pairing",
        mode: st.pair.mode,
        ...(st.pair.qr ? { qr: st.pair.qr } : {}),
        ...(st.pair.code ? { code: st.pair.code } : {}),
        ...(st.pair.error ? { error: st.pair.error } : {}),
      }
    }
    return { state: "unlinked" }
  }

  private importBundle(file: string): void {
    const data = JSON.parse(readFileSync(file, "utf8")) as {
      conversations?: Record<string, unknown>[]
      messages?: Record<string, unknown>[]
      contacts?: Record<string, unknown>[]
      groups?: Record<string, unknown>[]
      participants?: Record<string, unknown>[]
      communities?: Record<string, unknown>[]
    }
    const st = this.state
    // snapshot.json carries wire shapes; convert back to stored rows.
    for (const c of data.conversations ?? []) {
      const jid = String(c.chat ?? "")
      const row: SandboxConversation = {
        jid,
        name: c.name ? String(c.name) : undefined,
        last_msg_time: typeof c.last_time === "number" ? c.last_time : undefined,
        preview: c.preview ? String(c.preview) : undefined,
        unread: typeof c.unread === "number" ? c.unread : undefined,
        is_pinned: c.pinned ? 1 : 0,
        is_archived: c.archived ? 1 : 0,
        mentioned: c.mentioned ? 1 : 0,
      }
      const i = st.conversations.findIndex((x) => x.jid === jid)
      if (i >= 0) st.conversations[i] = row
      else st.conversations.push(row)
    }
    for (const m of data.messages ?? []) {
      const row: SandboxMessage = {
        id: String(m.id ?? ""),
        chat_id: String(m.chat ?? ""),
        contact_id: m.from_me ? "" : String(m.sender ?? ""),
        contact_name: m.from_me ? "You" : String(m.sender_name ?? ""),
        contact_short: m.from_me ? "You" : String(m.sender_name ?? ""),
        timestamp: typeof m.time === "number" ? m.time : nowS(),
        from_me: !!m.from_me,
        text: m.text ? String(m.text) : "",
        media_type: m.media ? String(m.media) : "",
        quoted_id: m.reply_to ? String(m.reply_to) : "",
      }
      const i = st.messages.findIndex((x) => x.id === row.id)
      if (i >= 0) st.messages[i] = row
      else st.messages.push(row)
    }
    for (const c of (data.contacts ?? []) as unknown as SandboxContact[]) {
      const i = st.contacts.findIndex((x) => x.id === c.id)
      if (i >= 0) st.contacts[i] = c
      else st.contacts.push(c)
    }
    for (const g of (data.groups ?? []) as unknown as SandboxGroup[]) {
      const i = st.groups.findIndex((x) => x.jid === g.jid)
      if (i >= 0) st.groups[i] = g
      else st.groups.push(g)
    }
    for (const p of (data.participants ?? []) as unknown as SandboxParticipant[]) {
      const i = st.participants.findIndex((x) => x.group_jid === p.group_jid && x.contact_id === p.contact_id)
      if (i >= 0) st.participants[i] = p
      else st.participants.push(p)
    }
    for (const c of (data.communities ?? []) as unknown as SandboxCommunity[]) {
      const i = st.communities.findIndex((x) => x.jid === c.jid)
      if (i >= 0) st.communities[i] = c
      else st.communities.push(c)
    }
  }
}
