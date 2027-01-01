// The hub daemon: the NDJSON server implementing docs/PROTOCOL.md, served over
// the loopback TCP transport.
// All network access goes through an injected NetworkPort factory; all state
// (tokens, audit, alias secret) lives under stateDir.

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { chmodSecure, mkdirSecure } from "../platform.ts"
import {
  healthFromStatus,
  healthSidecarDown,
  healthToWire,
  hubHealth,
  type Diagnostics,
  type NetHealth,
} from "../health.ts"
import { randomBytes } from "node:crypto"
import { join } from "node:path"
import {
  type ChatRef,
  type Message,
  type Profile,
  type RawProfile,
  canDraft,
  canRead,
  makeAliaser,
  projectMessage,
  resolveProfile,
} from "../profile.ts"
import {
  type AuditPort,
  type ChatSummary,
  type Clock,
  type NetEvent,
  type NetMessage,
  type NetworkPort,
  type NetworkStatus,
} from "../ports.ts"
import { DraftDenied, DraftStore, type Draft, type DraftEvent } from "../drafts.ts"
import {
  QueueStore,
  queuePath,
  type QueueEvent,
  type QueueItem,
  QueueDenied,
} from "../queue.ts"
import { modeMaySend } from "../config.ts"
import {
  SIDECAR_NOT_PAIRED_REASON,
  SIDECAR_RESTART_ACTION,
  SIDECAR_UNREACHABLE_REASON,
  SIDECAR_UP_REASON,
} from "../status.ts"
import {
  linkReason,
  linkState,
  noLinkedSession,
  repairSentence,
  type LinkState,
  type LinkStateKind,
} from "../linkstate.ts"
import { loadOnboard } from "../onboard/onboard.ts"
import { AuditLog } from "./audit.ts"
import { warmupStatus, WARMUP_WHY } from "../onboard/warmup.ts"
import {
  readConfigFile,
  resolveModes,
  effectiveMode,
  type ResolvedModes,
  type InteractionMode,
  type ModeSurface,
} from "../config.ts"
import { SendDenied, SendGuard, type SendPolicy } from "./sendguard.ts"
import { TokenStore } from "./tokens.ts"
import type { Conn, Transport } from "./transport.ts"

export type ErrorCode = "denied" | "bad_request" | "unavailable" | "not_found" | "internal"

// The sidecar states and their repairs live in hub/src/status.ts, so the
// daemon, the CLI, the MCP server and the doctor say the same thing. They
// are re-exported here because the daemon is where the reply is built.
export {
  PAIR_ACTION,
  SIDECAR_NOT_PAIRED_REASON,
  SIDECAR_RESTART_ACTION,
  SIDECAR_UNREACHABLE_REASON,
  SIDECAR_UP_REASON,
} from "../status.ts"

/** What a status reply says about the sidecar. */
export interface StatusReply {
  connected: boolean
  send_allowed: boolean
  profile: string
  /**
   * The interaction mode this client resolved to: `r` or `rw`.
   *
   * `r` means the client may read but not send: its sends go into the queue.
   */
  mode: InteractionMode
  /**
   * True when there is no linked session. It is the same fact as the health
   * state `logged_out` ("no linked session: pair first"), so the reply and
   * the health state cannot disagree about the same box.
   */
  logged_out: boolean
  /** connected: WhatsApp is connected. up: the sidecar answers but is not connected. unreachable: it does not answer. */
  sidecar: "connected" | "up" | "unreachable"
  /** Why the sidecar is not connected. */
  reason: string
  /** What repairs it. */
  action: string
  /** The coarse health state of the client. */
  state: string
  /** True when the session store holds a linked device; unknown when the sidecar does not say. */
  paired?: boolean
  /** The link state: linked, was_linked, never_linked or unknown. */
  link_state: LinkStateKind
  /** The number of groups in the directory, when the sidecar has one. */
  groupCount?: number
}

export class HubError extends Error {
  code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const HUMAN_RAW: RawProfile = {
  read: { chats: ["*"], fields: ["text", "time", "sender", "media", "raw_ids"] },
  draft: { chats: ["*"] },
}

const KNOWN_EVENTS = [
  "message",
  "mention",
  "reaction",
  "connection",
  "chats",
  "draft.put",
  "draft.approved",
  "draft.discarded",
  "draft.stale",
  "draft.expired",
  "queue.put",
  "queue.sending",
  "queue.sent",
  "queue.failed",
  "queue.cancelled",
  "messages_deleted",
]

interface ClientCtx {
  conn: Conn
  profile: Profile | null
  tokenId: string | null
  rawToken: string | null
  isHuman: boolean
  agentId: string
  /** The surface the client is: the TUI, the CLI or the MCP server. */
  surface: ModeSurface
  subscriptions: Set<string> | null
  closed: boolean
  queue: Promise<void>
}

export interface DaemonOptions {
  transport: Transport
  /** The endpoint file the transport publishes its loopback endpoint in. */
  endpoint: string
  /** Factory for the network adapter; called on start and after each drop. */
  network: () => Promise<NetworkPort>
  profiles?: Record<string, RawProfile>
  stateDir: string
  clock?: Clock
  audit?: AuditPort
  sendGuard?: SendGuard
  drafts?: DraftStore
  queue?: QueueStore
  /** The resolved interaction modes; the daemon reads them from the config when absent. */
  modes?: ResolvedModes
  sendPolicy?: Partial<SendPolicy>
  aliasSecret?: string
  reconnectMs?: number
  directoryTtlMs?: number
  /**
   * Called when a client asks the daemon to stop.
   *
   * A signal is not deliverable on every platform: on Windows the daemon
   * never sees a SIGTERM. The request over the transport is, so the daemon
   * asks its owner to shut it down.
   */
  onStopRequest?: () => void
  /** Paths shown by `health` so a failure can be debugged. */
  diagnostics?: Diagnostics
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function toMessage(nm: NetMessage): Message {
  return {
    id: nm.id,
    chat: { id: nm.chat, name: nm.chatName },
    sender: nm.sender,
    senderName: nm.senderName,
    text: nm.text,
    time: nm.time,
    hasMedia: nm.hasMedia,
    revoked: nm.revoked === true,
  }
}

/**
 * The link state, decided once and shared by every surface.
 *
 * The evidence is the sidecar's own answer (the live fact: the store holds a
 * linked device, or WhatsApp dropped the link) and the onboarding record
 * (the history: a device was linked once). The session store file is not
 * evidence: every sidecar start creates it, so on a fresh install it says
 * nothing about a device.
 */
function linkStateOf(st: NetworkStatus | null, stateDir: string): LinkState {
  return linkState({
    paired: st !== null && typeof st.paired === "boolean" ? st.paired : null,
    loggedOut: st !== null && st.loggedOut === true,
    record: loadOnboard(stateDir) !== null,
  })
}

export class Daemon {
  /** The endpoint file this daemon publishes its loopback endpoint in. */
  readonly endpoint: string
  private opts: DaemonOptions
  private transport: Transport
  private stateDir: string
  private clock: Clock
  private audit!: AuditPort
  private sendGuard!: SendGuard
  private drafts!: DraftStore
  private queue!: QueueStore
  private tokens!: TokenStore
  /** The resolved interaction modes, read from the config file and the environment. */
  private modes!: ResolvedModes
  private rawProfiles: Record<string, RawProfile>
  private profileCache = new Map<string, Profile>()
  private alias!: (v: string) => string
  private net: NetworkPort | null = null
  private lastNetError = ""
  private downSince: number | undefined
  private connected = false
  private closed = false
  private subscribers = new Set<ClientCtx>()
  private draftIndex = new Map<string, Draft>()
  private dirCache: { at: number; chats: ChatSummary[] } | null = null
  private chatNames = new Map<string, string>()

  private constructor(opts: DaemonOptions) {
    this.opts = opts
    this.transport = opts.transport
    this.endpoint = opts.endpoint
    this.stateDir = opts.stateDir
    this.clock = opts.clock ?? { now: () => Math.floor(Date.now() / 1000) }
    this.rawProfiles = { ...(opts.profiles ?? {}), human: HUMAN_RAW }
    this.modes = opts.modes ?? resolveModes(readConfigFile())
    this.init()
  }

  static create(opts: DaemonOptions): Daemon {
    return new Daemon(opts)
  }

  private init(): void {
    mkdirSecure(this.stateDir)
    try {
      chmodSecure(this.stateDir, 0o700)
    } catch {
      // best effort
    }

    let secret = this.opts.aliasSecret
    if (!secret) {
      const secretPath = join(this.stateDir, "alias.secret")
      try {
        secret = readFileSync(secretPath, "utf8").trim()
      } catch {
        secret = randomBytes(32).toString("hex")
        writeFileSync(secretPath, secret + "\n")
        try {
          chmodSecure(secretPath, 0o600)
        } catch {
          // best effort
        }
      }
    }
    this.alias = makeAliaser(secret)

    this.audit = this.opts.audit ?? new AuditLog(join(this.stateDir, "audit.jsonl"))
    this.sendGuard =
      this.opts.sendGuard ??
      new SendGuard({
        policy: this.opts.sendPolicy,
        audit: this.audit,
        gate: () => {
          const w = warmupStatus(this.stateDir)
          return w.sendAllowed ? null : `warmup: ${w.reason}. ${WARMUP_WHY}`
        },
      })
    this.tokens = new TokenStore(this.stateDir, { now: () => this.clock.now() })
    this.tokens.ensureHuman()
    this.drafts =
      this.opts.drafts ??
      new DraftStore({ now: () => this.clock.now(), emit: (e) => this.onDraftEvent(e) })
    // The outbox: shared state, like the drafts. The CLI queues into it and
    // the TUI reads it, so a read-only surface never loses work.
    this.queue =
      this.opts.queue ??
      new QueueStore({
        path: queuePath(this.stateDir),
        now: () => this.clock.now(),
        emit: (e) => this.onQueueEvent(e),
      })

    this.transport.onConnection((conn) => this.onConn(conn))
  }

  get humanToken(): string {
    return this.tokens.ensureHuman()
  }

  /** Resolve the effective mode for a client, given its surface and whether it holds the human token. */
  effectiveMode(surface: ModeSurface, accountIsHuman: boolean): InteractionMode {
    return effectiveMode(this.modes, surface, accountIsHuman)
  }

  /** The modes this daemon resolved from the config file and the environment. */
  get resolvedModes(): ResolvedModes {
    return this.modes
  }

  /**
   * Fan out a queue event.
   *
   * The queue is shared state: a person in the TUI has to see that the CLI
   * queued something, so the event goes out the same way the draft events do.
   */
  private onQueueEvent(ev: QueueEvent): void {
    this.fanout(ev.type, () => ({ type: ev.type, item: ev.item }))
  }

  async listen(): Promise<void> {
    await this.transport.listen(this.endpoint)
    void this.runNetwork()
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.net) {
      try {
        await this.net.close()
      } catch {
        // best effort
      }
      this.net = null
    }
    await this.transport.close()
  }

  // ---- network lifecycle ----

  private async runNetwork(): Promise<void> {
    const retry = this.opts.reconnectMs ?? 1000
    for (;;) {
      if (this.closed) return
      try {
        const port = await this.opts.network()
        this.net = port
        this.connected = true
        this.downSince = undefined
        await this.pump(port)
      } catch (e) {
        // factory failed or pump threw; fall through to retry
        this.lastNetError = e instanceof Error ? e.message : String(e)
      }
      this.connected = false
      this.net = null
      this.downSince ??= this.clock.now()
      if (this.closed) return
      await sleep(retry)
    }
  }

  private async pump(port: NetworkPort): Promise<void> {
    const it = port.events()[Symbol.asyncIterator]()
    for (;;) {
      const r = await it.next()
      if (r.done) return
      this.onNetEvent(r.value)
    }
  }

  // ---- fan-out ----

  private fanout(event: string, payloadFor: (ctx: ClientCtx) => unknown): void {
    for (const ctx of this.subscribers) {
      if (ctx.closed) continue
      if (ctx.subscriptions && !ctx.subscriptions.has(event)) continue
      let data: unknown
      try {
        data = payloadFor(ctx)
      } catch {
        continue
      }
      if (data === null || data === undefined) continue
      try {
        ctx.conn.send(JSON.stringify({ event, data }))
      } catch {
        // connection is going away
      }
    }
  }

  private onNetEvent(e: NetEvent): void {
    switch (e.type) {
      case "message":
      case "mention":
        this.onMessageEvent(e.type, e.message)
        break
      case "reaction":
        this.onReactionEvent(e)
        break
      case "connection":
        this.fanout("connection", () => ({ connected: e.connected }))
        break
      case "messages_deleted":
        this.onMessagesDeleted(e)
        break
      case "chats":
        this.fanout("chats", () => ({ refreshed: true }))
        break
    }
  }

  private onMessagesDeleted(e: Extract<NetEvent, { type: "messages_deleted" }>): void {
    this.fanout("messages_deleted", (ctx) => {
      const chatRef: ChatRef = { id: e.chat, name: this.chatNames.get(e.chat) ?? e.chat }
      if (!ctx.isHuman && !canRead(ctx.profile as Profile, chatRef)) return null
      return {
        chat: ctx.isHuman ? e.chat : this.alias(e.chat),
        ids: e.ids,
        mode: e.mode,
      }
    })
    this.fanout("chats", () => ({ refreshed: true }))
  }

  private onMessageEvent(kind: "message" | "mention", nm: NetMessage): void {
    this.drafts.sweep()
    if (!nm.fromMe) this.drafts.onIncoming(nm.chat)
    this.chatNames.set(nm.chat, nm.chatName)
    const m = toMessage(nm)
    this.fanout(kind, (ctx) => {
      if (ctx.isHuman) return { chat: nm.chat, message: nm }
      const proj = projectMessage(ctx.profile as Profile, m, this.alias, this.clock.now())
      if (!proj) return null
      return { chat: this.alias(nm.chat), message: proj }
    })
  }

  private onReactionEvent(e: Extract<NetEvent, { type: "reaction" }>): void {
    const name = this.chatNames.get(e.chat) ?? e.chat
    const chatRef: ChatRef = { id: e.chat, name }
    this.fanout("reaction", (ctx) => {
      if (!canRead(ctx.profile as Profile, chatRef)) return null
      return {
        chat: ctx.isHuman ? e.chat : this.alias(e.chat),
        messageId: e.messageId,
        emoji: e.emoji,
        from: ctx.isHuman ? e.from : this.alias(e.from),
      }
    })
  }

  private draftOfEvent(e: DraftEvent): Draft {
    return e.draft
  }

  private onDraftEvent(e: DraftEvent): void {
    const d = this.draftOfEvent(e)
    this.draftIndex.set(d.id, d)
    this.fanout(e.type, (ctx) => {
      if (!ctx.isHuman && !canDraft(ctx.profile as Profile, d.chat)) return null
      if (ctx.isHuman) return e
      const draft = { ...d, chat: { id: this.alias(d.chat.id), name: d.chat.name } }
      if (e.type === "draft.approved") {
        return { type: e.type, draft, finalText: e.finalText, edited: e.edited }
      }
      return { type: e.type, draft }
    })
  }

  // ---- connections and dispatch ----

  private onConn(conn: Conn): void {
    const ctx: ClientCtx = {
      conn,
      profile: null,
      tokenId: null,
      rawToken: null,
      isHuman: false,
      agentId: "",
      surface: "cli",
      subscriptions: null,
      closed: false,
      queue: Promise.resolve(),
    }
    conn.onLine((line) => {
      ctx.queue = ctx.queue.then(() => this.dispatch(ctx, line))
    })
    conn.onClose(() => {
      ctx.closed = true
      this.subscribers.delete(ctx)
    })
  }

  private respond(ctx: ClientCtx, id: unknown, result: unknown): void {
    if (ctx.closed) return
    try {
      ctx.conn.send(JSON.stringify({ id, result }))
    } catch {
      // going away
    }
  }

  private respondError(ctx: ClientCtx, id: unknown, code: ErrorCode, message: string): void {
    if (ctx.closed) return
    try {
      ctx.conn.send(JSON.stringify({ id, error: { code, message } }))
    } catch {
      // going away
    }
  }

  private auditReq(
    ctx: ClientCtx,
    method: string,
    params: Record<string, unknown>,
    allowed: boolean,
    reason?: string,
  ): void {
    const chatParam = params.chat
    let size: number | undefined
    if (typeof params.text === "string") size = params.text.length
    this.audit.record({
      ts: this.clock.now(),
      actor: ctx.profile?.name ?? "anonymous",
      action: method,
      chatAlias: typeof chatParam === "string" ? this.alias(chatParam) : undefined,
      size,
      allowed,
      reason,
    })
  }

  private async dispatch(ctx: ClientCtx, line: string): Promise<void> {
    let req: { id?: unknown; method?: unknown; params?: unknown; auth?: unknown; surface?: unknown }
    try {
      req = JSON.parse(line)
    } catch {
      this.respondError(ctx, null, "bad_request", "invalid JSON")
      return
    }
    if (req === null || typeof req !== "object") {
      this.respondError(ctx, null, "bad_request", "invalid request")
      return
    }
    const id = req.id ?? null
    const method = typeof req.method === "string" ? req.method : ""
    const params =
      req.params !== null && typeof req.params === "object" && !Array.isArray(req.params)
        ? (req.params as Record<string, unknown>)
        : {}

    if (!ctx.profile) {
      const token = typeof req.auth === "string" ? req.auth : null
      const who = token ? this.tokens.resolve(token) : null
      if (!who) {
        this.auditReq(ctx, method || "auth", params, false, "invalid or missing token")
        this.respondError(ctx, id, "denied", token ? "invalid token" : "auth required")
        return
      }
      try {
        ctx.profile = this.profileFor(who.profile)
      } catch (e) {
        this.auditReq(ctx, method || "auth", params, false, "unknown profile")
        this.respondError(ctx, id, "denied", e instanceof Error ? e.message : "unknown profile")
        return
      }
      ctx.tokenId = who.id
      ctx.agentId = who.id
      ctx.rawToken = token
      ctx.isHuman = ctx.profile.name === "human"
    }
    // Record the client's surface (tui/cli/mcp) from the request; default to cli.
    ctx.surface = typeof req.surface === "string" && /^(tui|cli|mcp)$/.test(req.surface)
      ? (req.surface as ModeSurface)
      : "cli"

    if (req.auth !== undefined && req.auth !== ctx.rawToken) {
      this.auditReq(ctx, method || "auth", params, false, "token mismatch")
      this.respondError(ctx, id, "denied", "token mismatch")
      return
    }

    if (!method) {
      this.auditReq(ctx, "invalid", params, false, "missing method")
      this.respondError(ctx, id, "bad_request", "missing method")
      return
    }

    try {
      const result = await this.route(ctx, method, params)
      this.auditReq(ctx, method, params, true)
      this.respond(ctx, id, result)
      if (method === "subscribe") this.subscribers.add(ctx)
    } catch (e) {
      const code = e instanceof HubError ? e.code : e instanceof SendDenied ? "denied" : "internal"
      const message = e instanceof Error ? e.message : String(e)
      this.auditReq(ctx, method, params, false, message)
      this.respondError(ctx, id, code, message)
    }
  }

  private profileFor(name: string): Profile {
    const cached = this.profileCache.get(name)
    if (cached) return cached
    const p = resolveProfile(this.rawProfiles, name)
    this.profileCache.set(name, p)
    return p
  }

  private requireNet(): NetworkPort {
    if (!this.net) throw new HubError("unavailable", "network adapter not connected")
    return this.net
  }

  private async netCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof HubError) throw e
      throw new HubError("unavailable", e instanceof Error ? e.message : String(e))
    }
  }

  private requireHuman(ctx: ClientCtx): void {
    if (!ctx.isHuman) throw new HubError("denied", "human only")
  }

  private outId(ctx: ClientCtx, jid: string): string {
    return ctx.isHuman ? jid : this.alias(jid)
  }

  private outDraft(ctx: ClientCtx, d: Draft): unknown {
    if (ctx.isHuman) return d
    return { ...d, chat: { id: this.alias(d.chat.id), name: d.chat.name } }
  }

  // ---- chat directory: resolves raw jids and agent aliases to ChatRef ----

  private async directory(): Promise<ChatSummary[]> {
    const ttl = (this.opts.directoryTtlMs ?? 5000) / 1000
    if (this.dirCache && this.clock.now() - this.dirCache.at < ttl) return this.dirCache.chats
    const chats = await this.netCall(() => this.requireNet().chats())
    this.dirCache = { at: this.clock.now(), chats }
    for (const c of chats) this.chatNames.set(c.chat, c.name)
    return chats
  }

  private async resolveChat(_ctx: ClientCtx, param: unknown): Promise<ChatRef> {
    if (typeof param !== "string" || param.length === 0) {
      throw new HubError("bad_request", "chat required")
    }
    const chats = await this.directory()
    for (const c of chats) {
      if (c.chat === param) return { id: c.chat, name: c.name }
    }
    for (const c of chats) {
      if (this.alias(c.chat) === param) return { id: c.chat, name: c.name }
    }
    return { id: param, name: param }
  }

  private async requireReadable(ctx: ClientCtx, chat: ChatRef): Promise<void> {
    if (!canRead(ctx.profile as Profile, chat)) {
      throw new HubError("denied", `profile ${ctx.profile?.name} may not read ${chat.name}`)
    }
  }

  // ---- method router ----

  private async route(ctx: ClientCtx, method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "status":
        return this.mStatus(ctx)
      case "health":
        return this.mHealth(ctx)
      case "chats":
        return this.mChats(ctx, params)
      case "sync":
        return this.mSync(ctx)
      case "groups":
        return this.mGroups(ctx, params)
      case "group.info":
        return this.mGroupInfo(ctx, params)
      case "group.participants":
        return this.mGroupParticipants(ctx, params)
      case "communities":
        return this.mCommunities(ctx, params)
      case "community.info":
        return this.mCommunityInfo(ctx, params)
      case "snapshot.export":
        return this.mSnapshotExport(ctx, params)
      case "snapshot.import":
        return this.mSnapshotImport(ctx, params)
      case "read":
        return this.mRead(ctx, params)
      case "search":
        return this.mSearch(ctx, params)
      case "subscribe":
        return this.mSubscribe(ctx, params)
      case "draft.put":
        return this.mDraftPut(ctx, params)
      case "draft.list":
        return this.mDraftList(ctx, params)
      case "draft.discard":
        return this.mDraftDiscard(ctx, params)
      case "draft.approve":
        return this.mDraftApprove(ctx, params)
      case "send":
        return this.mSend(ctx, params)
      case "auth.state":
        return this.mAuthState(ctx)
      case "auth.login":
        return this.mAuthLogin(ctx, params)
      case "auth.logout":
        return this.mAuthLogout(ctx)
      case "queue.put":
        return this.mQueuePut(ctx, params)
      case "queue.list":
        return this.mQueueList(ctx, params)
      case "queue.cancel":
        return this.mQueueCancel(ctx, params)
      case "queue.send":
        return this.mQueueSend(ctx, params)
      case "queue.mode":
        return this.mQueueMode(ctx)
      case "mark_read":
        return this.mMarkRead(ctx, params)
      case "archive":
        return this.mArchive(ctx, params)
      case "pin_chat":
        return this.mPinChat(ctx, params)
      case "delete_messages":
        return this.mDeleteMessages(ctx, params)
      case "refresh":
        return this.mRefresh(ctx, params)
      case "backfill":
        return this.mBackfill(ctx, params)
      case "token.create":
        return this.mTokenCreate(ctx, params)
      case "token.revoke":
        return this.mTokenRevoke(ctx, params)
      case "profiles.list":
        return this.mProfilesList(ctx)
      case "daemon.stop":
        return this.mDaemonStop(ctx)
      default:
        throw new HubError("bad_request", `unknown method ${JSON.stringify(method)}`)
    }
  }

  /**
   * The stop request.
   *
   * Only the human may stop the hub, and the answer goes out before the
   * daemon goes away: the client needs the acknowledgement.
   */
  private mDaemonStop(ctx: ClientCtx): unknown {
    this.requireHuman(ctx)
    const onStop = this.opts.onStopRequest
    setTimeout(() => {
      try {
        onStop?.()
      } catch {
        // the daemon stops anyway
      }
    }, 50)
    return { stopping: true }
  }

  /**
   * The link state, decided once and shared by every surface.
   *
   * The evidence is the sidecar's own answer (the live fact: the store holds
   * a linked device, or WhatsApp dropped the link) and the onboarding record
   * (the history: a device was linked once). The session store file is not
   * evidence: every sidecar start creates it, so on a fresh install it says
   * nothing about a device.
   */
  private async mStatus(ctx: ClientCtx): Promise<unknown> {
    const profile = ctx.profile as Profile
    if (!this.net) {
      // The daemon has no adapter: the sidecar is not there. That is a
      // different problem from "the sidecar answered and WhatsApp is not
      // connected", and the caller has to be able to tell them apart.
      return {
        connected: false,
        send_allowed: false,
        profile: profile.name,
        mode: this.effectiveMode(ctx.surface, ctx.isHuman),
        logged_out: false,
        sidecar: "unreachable",
        reason: SIDECAR_UNREACHABLE_REASON,
        action: SIDECAR_RESTART_ACTION,
        state: "sidecar_down",
        link_state: linkStateOf(null, this.stateDir).kind,
      }
    }
    let st: NetworkStatus
    try {
      st = await this.requireNet().status()
    } catch (e) {
      // The sidecar did not answer.
      return {
        connected: false,
        send_allowed: false,
        profile: profile.name,
        mode: this.effectiveMode(ctx.surface, ctx.isHuman),
        logged_out: false,
        sidecar: "unreachable",
        reason: e instanceof Error ? e.message : String(e),
        action: SIDECAR_RESTART_ACTION,
        state: "sidecar_down",
        link_state: linkStateOf(null, this.stateDir).kind,
      }
    }
    // Paired is unknown when the sidecar does not report it (an older
    // sidecar), false when it says the store holds no linked device.
    const paired = st.paired
    // The link state: one decision, shared with the doctor and the health
    // hint, so no two surfaces can name different commands.
    const link = linkStateOf(st, this.stateDir)
    // The coarse health state, when the adapter can give one. A sidecar
    // without `health` keeps the connected/disconnected pair.
    let state: string = st.connected ? "ready" : "disconnected"
    try {
      state = (await this.netFacts(st)).net.state
    } catch {
      // keep the coarse state
    }
    // The effective mode of this client. The status says it, so a surface
    // does not have to guess whether its send will go out or into the queue.
    const mode = this.effectiveMode(ctx.surface, ctx.isHuman)
    const out: StatusReply = {
      connected: st.connected,
      // Sending is allowed only when the mode allows it and the network can
      // send. A read-only surface gets false even though the device can send:
      // its send goes into the queue instead.
      send_allowed: ctx.isHuman && st.capabilities.send && modeMaySend(mode),
      profile: profile.name,
      // The interaction mode this client resolved to.
      mode,
      // There is no linked session. It is the same fact as the health state
      // `logged_out`, so the reply and the health state agree.
      logged_out: noLinkedSession(link),
      // The sidecar state: connected, up (but not linked) or unreachable.
      sidecar: st.connected ? "connected" : "up",
      reason: st.connected
        ? ""
        : link.kind === "was_linked"
          ? linkReason(link)
          : link.kind === "never_linked"
            ? SIDECAR_NOT_PAIRED_REASON
            : SIDECAR_UP_REASON,
      action: st.connected
        ? ""
        : link.kind === "was_linked"
          ? repairSentence(link)
          : link.kind === "never_linked"
            ? repairSentence(link)
            : SIDECAR_RESTART_ACTION,
      state,
      paired,
      link_state: link.kind,
    }
    // The directory counts, read from the new store tables, so a surface
    // that only asks for the status learns how much the directory holds.
    // A sidecar without a directory simply has none.
    const net = this.requireNet()
    if (net.groups) {
      try {
        const groups = await this.netCall(() => net.groups!({ limit: 1000 }))
        out.groupCount = groups.length
      } catch {
        // The directory is not readable: the status stays without the count.
      }
    }
    return out
  }

  /**
   * The sidecar's health, or the hub's own view of it, and the link state
   * that goes with it.
   *
   * The hub can always answer, even when the sidecar cannot: the health
   * model has a state for the sidecar being down, and that state is more
   * useful than an error.
   *
   * The health state and the link state are decided from the same facts, so
   * `logged_out` in the health reply and `logged_out` in the doctor's facts
   * mean the same thing on the same box.
   */
  private async netFacts(known?: NetworkStatus | null): Promise<{ net: NetHealth; link: LinkState }> {
    const now = this.clock.now()
    const net = this.net
    if (!net) {
      return {
        net: healthSidecarDown(this.lastNetError || "not connected to the sidecar", now, this.downSince),
        link: linkStateOf(null, this.stateDir),
      }
    }
    try {
      const health = net.health ? await net.health() : healthFromStatus((await net.status()).connected, now)
      // The device state the sidecar knows: WhatsApp can log this device out
      // on its own, and wa never re-pairs on its own. The health state has to
      // say so, or a surface would report a transient glitch.
      let link = linkStateOf(null, this.stateDir)
      try {
        const st = known !== undefined && known !== null ? known : await net.status()
        link = linkStateOf(st, this.stateDir)
        if (noLinkedSession(link)) {
          health.state = "logged_out"
          health.loggedIn = false
          health.connected = false
          health.lastError = { message: linkReason(link), code: "logged_out", at: now, permanent: true }
          if (!health.warnings.includes("logged_out")) health.warnings.push("logged_out")
        }
      } catch {
        // the status call failed: keep the health facts as they are
      }
      return { net: health, link }
    } catch (e) {
      return {
        net: healthSidecarDown(e instanceof Error ? e.message : String(e), now, this.downSince),
        link: linkStateOf(null, this.stateDir),
      }
    }
  }

  /** The sidecar's health, or the hub's own view of it. */
  private async netHealth(): Promise<NetHealth> {
    return (await this.netFacts()).net
  }

  /** Structured client health: logged in, connected, syncing, or what is wrong. Read-only, any profile. */
  private async mHealth(ctx: ClientCtx): Promise<unknown> {
    const profile = ctx.profile as Profile
    const facts = await this.netFacts()
    const net = facts.net
    let sendAllowed = false
    if (this.net && ctx.isHuman && net.state !== "logged_out") {
      try {
        sendAllowed = (await this.net.status()).capabilities.send
      } catch {
        // unreachable: not allowed
      }
    }
    return healthToWire(
      hubHealth(net, {
        sendAllowed,
        profile: profile.name,
        diagnostics: this.opts.diagnostics ?? { stateDir: this.stateDir },
        // the linked account identifies the owner; agents only learn that one exists
        redactAccount: !ctx.isHuman,
        // the link state, shared with the doctor and the status reply
        link: facts.link,
      }),
    )
  }

  private async mChats(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const profile = ctx.profile as Profile
    const limit = typeof params.limit === "number" ? params.limit : undefined
    const chats = await this.netCall(() =>
      this.requireNet().chats(limit !== undefined ? { limit } : undefined),
    )
    const out: unknown[] = []
    for (const c of chats) {
      const ref: ChatRef = { id: c.chat, name: c.name }
      if (!canRead(profile, ref)) continue
      if (ctx.isHuman) {
        out.push(c)
      } else {
        out.push({
          ...c,
          chat: this.alias(c.chat),
          preview: profile.readFields.includes("text") ? c.preview : "",
        })
      }
    }
    return out
  }

  /**
   * The groups the account may see.
   *
   * The group directory is metadata about who is in which group, not
   * message content, so an agent account that may read no chat at all
   * still gets the group list: the list says which groups exist, not what
   * was said in them. The group id is aliased for an agent account, so the
   * same aliasing as the chat list applies.
   */
  private async mGroups(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const net = this.requireNet()
    if (!net.groups) throw new HubError("unavailable", "the network adapter has no group directory")
    const limit = typeof params.limit === "number" ? params.limit : undefined
    const groups = await this.netCall(() => net.groups!(limit !== undefined ? { limit } : undefined))
    if (ctx.isHuman) return groups
    return groups.map((g) => ({
      jid: this.alias(g.jid),
      name: g.name,
      topic: g.topic,
      owner: g.owner,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
      participantCount: g.participantCount,
      communityJid: g.communityJid,
      isCommunity: g.isCommunity,
    }))
  }

  /**
   * One group and its members.
   *
   * The group is resolved by its JID or by its name, the same way a chat
   * is, so `wa group info "Book Club"` works like `wa read "Book Club"`.
   */
  private async mGroupInfo(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const net = this.requireNet()
    if (!net.groupInfo) throw new HubError("unavailable", "the network adapter has no group info")
    const group = await this.resolveChat(ctx, params.group)
    const info = await this.netCall(() => net.groupInfo!(group.id))
    if (ctx.isHuman) return info
    return {
      group: {
        jid: this.alias(info.group.jid),
        name: info.group.name,
        topic: info.group.topic,
        owner: info.group.owner,
        createdAt: info.group.createdAt,
        updatedAt: info.group.updatedAt,
        participantCount: info.group.participantCount,
        communityJid: info.group.communityJid,
        isCommunity: info.group.isCommunity,
      },
      participants: info.participants.map((p) => ({
        group: p.group,
        contact: this.alias(p.contact),
        role: p.role,
        addedAt: p.addedAt,
        name: p.name,
      })),
    }
  }

  /**
   * The members of one group.
   *
   * The membership is metadata about the people in a group, not the
   * messages they sent, so it is not gated on the read capabilities the way
   * the messages are.
   */
  private async mGroupParticipants(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const net = this.requireNet()
    if (!net.groupParticipants) throw new HubError("unavailable", "the network adapter has no group participants")
    const group = await this.resolveChat(ctx, params.group)
    const parts = await this.netCall(() => net.groupParticipants!(group.id))
    if (ctx.isHuman) return parts
    return parts.map((p) => ({
      group: p.group,
      contact: this.alias(p.contact),
      role: p.role,
      addedAt: p.addedAt,
      name: p.name,
    }))
  }

  /**
   * The communities the account may see.
   *
   * Like the group directory, a community is metadata about how chats are
   * organized, not message content, so it is not gated on read capabilities.
   */
  private async mCommunities(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const net = this.requireNet()
    if (!net.communities) throw new HubError("unavailable", "the network adapter has no community directory")
    const limit = typeof params.limit === "number" ? params.limit : undefined
    const communities = await this.netCall(() => net.communities!(limit !== undefined ? { limit } : undefined))
    if (ctx.isHuman) return communities
    return communities.map((c) => ({
      jid: this.alias(c.jid),
      name: c.name,
      owner: c.owner,
      createdAt: c.createdAt,
      groupCount: c.groupCount,
    }))
  }

  /**
   * One community and the groups that belong to it.
   *
   * The community is addressed by its JID; like a group, an agent account
   * sees the aliased ids.
   */
  private async mCommunityInfo(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const net = this.requireNet()
    if (!net.communityInfo) throw new HubError("unavailable", "the network adapter has no community info")
    const community = typeof params.community === "string" ? params.community : ""
    if (community === "") throw new HubError("bad_request", "community required")
    const info = await this.netCall(() => net.communityInfo!(community))
    if (ctx.isHuman) return info
    return {
      community: {
        jid: this.alias(info.community.jid),
        name: info.community.name,
        owner: info.community.owner,
        createdAt: info.community.createdAt,
        groupCount: info.community.groupCount,
      },
      groups: info.groups.map((g) => ({
        community: this.alias(g.community),
        group: this.alias(g.group),
        name: g.name,
      })),
    }
  }

  /**
   * Forces the network to resync its app state: pins, archives, read marks
   * and the group directory are refetched from WhatsApp. Like the directory
   * reads it is account metadata, not message content.
   */
  private async mSync(ctx: ClientCtx): Promise<unknown> {
    const net = this.requireNet()
    if (!net.sync) throw new HubError("unavailable", "the network adapter cannot sync")
    return this.netCall(() => net.sync!())
  }

  private async mRead(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const profile = ctx.profile as Profile
    const chat = await this.resolveChat(ctx, params.chat)
    await this.requireReadable(ctx, chat)
    const limit = typeof params.limit === "number" ? params.limit : undefined
    const before = typeof params.before === "string" ? params.before : undefined
    const msgs = await this.netCall(() =>
      this.requireNet().messages(chat.id, { limit, before }),
    )
    const out: unknown[] = []
    for (const nm of msgs) {
      const m = toMessage(nm)
      if (ctx.isHuman) {
        out.push(nm)
      } else {
        const proj = projectMessage(profile, m, this.alias, this.clock.now())
        if (proj) out.push(proj)
      }
    }
    return out
  }

  private async mSearch(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const profile = ctx.profile as Profile
    const query = params.query
    if (typeof query !== "string" || query.length === 0) {
      throw new HubError("bad_request", "query required")
    }
    let chatId: string | undefined
    if (params.chat !== undefined) {
      const chat = await this.resolveChat(ctx, params.chat)
      await this.requireReadable(ctx, chat)
      chatId = chat.id
    }
    const limit = typeof params.limit === "number" ? params.limit : undefined
    const msgs = await this.netCall(() => this.requireNet().search(query, { chat: chatId, limit }))
    const out: unknown[] = []
    for (const nm of msgs) {
      const m = toMessage(nm)
      if (ctx.isHuman) {
        out.push(nm)
      } else {
        const proj = projectMessage(profile, m, this.alias, this.clock.now())
        if (proj) out.push(proj)
      }
    }
    return out
  }

  private mSubscribe(ctx: ClientCtx, params: Record<string, unknown>): unknown {
    const events = params.events
    if (events !== undefined) {
      if (!Array.isArray(events) || events.some((e) => typeof e !== "string")) {
        throw new HubError("bad_request", "events must be an array of strings")
      }
      for (const e of events as string[]) {
        if (!KNOWN_EVENTS.includes(e)) {
          throw new HubError("bad_request", `unknown event ${JSON.stringify(e)}`)
        }
      }
      ctx.subscriptions = new Set(events as string[])
    } else {
      ctx.subscriptions = null
    }
    return { subscribed: true }
  }

  private async mDraftPut(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const profile = ctx.profile as Profile
    const chat = await this.resolveChat(ctx, params.chat)
    const text = params.text
    if (typeof text !== "string") throw new HubError("bad_request", "text required")
    const replyTo = typeof params.replyTo === "string" ? params.replyTo : undefined
    const note = typeof params.note === "string" ? params.note : undefined
    try {
      const d = this.drafts.put(profile, chat, ctx.agentId, text, { replyTo, note })
      return this.outDraft(ctx, d)
    } catch (e) {
      if (e instanceof DraftDenied) {
        const msg = e.message
        throw new HubError(msg.includes("may not draft") ? "denied" : "bad_request", msg)
      }
      throw e
    }
  }

  private async mDraftList(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const profile = ctx.profile as Profile
    let chatId: string | undefined
    if (params.chat !== undefined) {
      chatId = (await this.resolveChat(ctx, params.chat)).id
    }
    const out: unknown[] = []
    for (const d of params.all === true ? this.drafts.all(chatId) : this.drafts.pending(chatId)) {
      if (!ctx.isHuman && !canDraft(profile, d.chat)) continue
      out.push(this.outDraft(ctx, d))
    }
    return out
  }

  private async mDraftDiscard(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const id = params.id
    if (typeof id !== "string") throw new HubError("bad_request", "id required")
    const known = this.draftIndex.get(id)
    if (known && !ctx.isHuman && known.agent !== ctx.agentId) {
      throw new HubError("denied", "not your draft")
    }
    try {
      const d = this.drafts.discard(id)
      return this.outDraft(ctx, d)
    } catch (e) {
      if (e instanceof DraftDenied) {
        throw new HubError(e.message.includes("unknown draft") ? "not_found" : "bad_request", e.message)
      }
      throw e
    }
  }

  private async mDraftApprove(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const id = params.id
    if (typeof id !== "string") throw new HubError("bad_request", "id required")
    const finalText = typeof params.text === "string" ? params.text : undefined
    const pending = this.draftIndex.get(id)
    if (!pending) throw new HubError("not_found", `unknown draft ${id}`)
    if (pending.state !== "pending") {
      throw new HubError("bad_request", `draft ${id} is ${pending.state}`)
    }
    const text = finalText ?? pending.text
    const chat = pending.chat
    await this.sendGuard.check(chat.id)
    await this.netCall(() => this.requireNet().send(chat.id, text, { replyTo: pending.replyTo }))
    this.sendGuard.record(this.alias(chat.id), "human", text.length)
    try {
      const { draft } = this.drafts.approve(id, text)
      return this.outDraft(ctx, draft)
    } catch (e) {
      if (e instanceof DraftDenied) throw new HubError("bad_request", e.message)
      throw e
    }
  }

  private async mSend(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const chat = await this.resolveChat(ctx, params.chat)
    const text = params.text
    if (typeof text !== "string" || text.length === 0) {
      throw new HubError("bad_request", "text required")
    }
    const replyTo = typeof params.replyTo === "string" ? params.replyTo : undefined
    const mode = this.effectiveMode(ctx.surface, ctx.isHuman)
    if (!modeMaySend(mode)) {
      // Read-only: the message goes to the queue instead of the wire. The
      // queue is the outbox: a person in the TUI sends it later.
      const note = typeof params.note === "string" ? params.note : undefined
      const sendAfter = typeof params.sendAfter === "number" ? params.sendAfter : 0
      const item = this.queue.put({ chat, text, author: ctx.agentId, replyTo, note, sendAfter })
      return { ok: true, queued: true, id: item.id }
    }
    const st = await this.netCall(() => this.requireNet().status())
    if (!st.capabilities.send) throw new HubError("denied", "network is read-only")
    await this.sendGuard.check(chat.id)
    await this.netCall(() => this.requireNet().send(chat.id, text, { replyTo }))
    this.sendGuard.record(this.alias(chat.id), "human", text.length)
    return { ok: true, queued: false }
  }

  /**
   * The WhatsApp link state, as the sidecar reports it.
   *
   * Human only: the view carries the account's phone number while linked.
   * An adapter without the auth methods gets the same refusal the TUI
   * already words as "this hub cannot link or unlink yet".
   */
  private async mAuthState(ctx: ClientCtx): Promise<unknown> {
    this.requireHuman(ctx)
    const net = this.requireNet()
    if (!net.authState) throw new HubError("bad_request", "this hub cannot link or unlink yet")
    return this.netCall(() => net.authState!())
  }

  /** Starts a pairing session (`qr` or `code`); the view is polled for codes. */
  private async mAuthLogin(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const net = this.requireNet()
    if (!net.authLogin) throw new HubError("bad_request", "this hub cannot link or unlink yet")
    const mode = params.mode === "code" ? "code" : "qr"
    const phone = typeof params.phone === "string" && params.phone !== "" ? params.phone : undefined
    return this.netCall(() => net.authLogin!(mode, phone))
  }

  /** Unlinks this device from WhatsApp. */
  private async mAuthLogout(ctx: ClientCtx): Promise<unknown> {
    this.requireHuman(ctx)
    const net = this.requireNet()
    if (!net.authLogout) throw new HubError("bad_request", "this hub cannot link or unlink yet")
    return this.netCall(() => net.authLogout!())
  }

  /**
   * Put a message in the queue.
   *
   * Any account that may draft may queue: the queue is the outbox, and an
   * `r` surface uses it the way an email client uses its outbox. The message
   * is not sent until a `rw` surface (the TUI, usually) sends it.
   */
  private async mQueuePut(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const chat = await this.resolveChat(ctx, params.chat)
    const text = params.text
    if (typeof text !== "string" || text.length === 0) {
      throw new HubError("bad_request", "text required")
    }
    const replyTo = typeof params.replyTo === "string" ? params.replyTo : undefined
    const note = typeof params.note === "string" ? params.note : undefined
    const sendAfter = typeof params.sendAfter === "number" ? params.sendAfter : 0
    const label = typeof params.label === "string" ? params.label : undefined
    try {
      const item = this.queue.put({ chat, text, author: ctx.agentId, replyTo, note, sendAfter, label })
      return this.outQueueItem(ctx, item)
    } catch (e) {
      if (e instanceof QueueDenied) throw new HubError("bad_request", e.message)
      throw e
    }
  }

  /** List the queued messages, optionally filtered by chat or label. */
  private async mQueueList(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    let chatId: string | undefined
    if (params.chat !== undefined) {
      chatId = (await this.resolveChat(ctx, params.chat)).id
    }
    const label = typeof params.label === "string" ? params.label : undefined
    const out: unknown[] = []
    for (const item of this.queue.pending(label)) {
      if (chatId !== undefined && item.chat.id !== chatId) continue
      out.push(this.outQueueItem(ctx, item))
    }
    return out
  }

  /** Cancel a queued message. Only the author or the human may cancel. */
  private async mQueueCancel(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const id = params.id
    if (typeof id !== "string") throw new HubError("bad_request", "id required")
    const item = this.queue.byId(id)
    if (!item) throw new HubError("not_found", `unknown message ${id}`)
    if (!ctx.isHuman && item.author !== ctx.agentId) {
      throw new HubError("denied", "not your message")
    }
    try {
      const cancelled = this.queue.cancel(id)
      return this.outQueueItem(ctx, cancelled)
    } catch (e) {
      if (e instanceof QueueDenied) throw new HubError("bad_request", e.message)
      throw e
    }
  }

  /** Send a queued message now. Only a `rw` surface may do this. */
  private async mQueueSend(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const id = params.id
    if (typeof id !== "string") throw new HubError("bad_request", "id required")
    const item = this.queue.byId(id)
    if (!item) throw new HubError("not_found", `unknown message ${id}`)
    const mode = this.effectiveMode(ctx.surface, ctx.isHuman)
    if (!modeMaySend(mode)) {
      throw new HubError("denied", `surface ${ctx.surface} is ${mode}; only rw may send`)
    }
    const st = await this.netCall(() => this.requireNet().status())
    if (!st.capabilities.send) throw new HubError("denied", "network is read-only")
    this.queue.claim(id)
    try {
      await this.sendGuard.check(item.chat.id)
      await this.netCall(() => this.requireNet().send(item.chat.id, item.text, { replyTo: item.replyTo }))
      this.sendGuard.record(this.alias(item.chat.id), "human", item.text.length)
      this.queue.sent(id)
      return this.outQueueItem(ctx, this.queue.byId(id) as QueueItem)
    } catch (e) {
      this.queue.failed(id, e instanceof Error ? e.message : String(e))
      throw e
    }
  }

  /** The effective mode of this client's surface. */
  private mQueueMode(ctx: ClientCtx): unknown {
    const mode = this.effectiveMode(ctx.surface, ctx.isHuman)
    return { surface: ctx.surface, mode }
  }

  /**
   * The snapshot export.
   *
   * Only the human may export: the snapshot carries every conversation,
   * not only the ones an agent may read.
   */
  private async mSnapshotExport(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const net = this.requireNet()
    if (!net.snapshotExport) throw new HubError("unavailable", "the network adapter has no snapshot export")
    const out = typeof params.out === "string" ? params.out : undefined
    return this.netCall(() => net.snapshotExport!({ out }))
  }

  /**
   * The snapshot import.
   *
   * Only the human may import: the snapshot overwrites the store.
   */
  private async mSnapshotImport(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const net = this.requireNet()
    if (!net.snapshotImport) throw new HubError("unavailable", "the network adapter has no snapshot import")
    const dir = typeof params.dir === "string" ? params.dir : undefined
    return this.netCall(() => net.snapshotImport!({ dir }))
  }

  /** Shape a queue item for the wire, aliasing the chat for agents. */
  private outQueueItem(ctx: ClientCtx, item: QueueItem): unknown {
    if (ctx.isHuman) return item
    return {
      id: item.id,
      chat: { id: this.alias(item.chat.id), name: item.chat.name },
      text: item.text,
      replyTo: item.replyTo,
      note: item.note,
      author: item.author,
      label: item.label,
      sendAfter: item.sendAfter,
      state: item.state,
      attempts: item.attempts,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      error: item.error,
    }
  }


  private async mMarkRead(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const chat = await this.resolveChat(ctx, params.chat)
    const read = params.read !== false
    await this.netCall(() => this.requireNet().markRead(chat.id, read))
    return { ok: true }
  }

  private async mArchive(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const chat = await this.resolveChat(ctx, params.chat)
    const archive = params.archive !== false
    const net = this.requireNet()
    if (!net.archiveChat) throw new HubError("unavailable", "the network adapter cannot archive chats")
    await this.netCall(() => net.archiveChat!(chat.id, archive))
    return { ok: true }
  }

  private async mPinChat(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const chat = await this.resolveChat(ctx, params.chat)
    const pinned = params.pinned !== false
    const net = this.requireNet()
    if (!net.pinChat) throw new HubError("unavailable", "the network adapter cannot pin chats")
    await this.netCall(() => net.pinChat!(chat.id, pinned))
    return { ok: true, chat: chat.id, pinned }
  }

  private async mDeleteMessages(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    this.requireHuman(ctx)
    const chat = await this.resolveChat(ctx, params.chat)
    const ids = Array.isArray(params.ids) ? params.ids.filter((id): id is string => typeof id === "string" && id.length > 0) : []
    if (ids.length === 0) throw new HubError("bad_request", "ids required")
    const mode = params.mode === "everyone" ? "everyone" : params.mode === "me" ? "me" : null
    if (!mode) throw new HubError("bad_request", "mode must be me or everyone")
    const net = this.requireNet()
    if (!net.deleteMessages) throw new HubError("unavailable", "the network adapter cannot delete messages")
    return this.netCall(() => net.deleteMessages!(chat.id, ids, mode))
  }

  private async mRefresh(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const net = this.requireNet()
    if (!net.refresh) throw new HubError("unavailable", "the network adapter cannot refresh history")
    const chats = typeof params.chats === "number" ? params.chats : undefined
    const messagesPerChat = typeof params.messagesPerChat === "number" ? params.messagesPerChat : undefined
    const wait = params.wait !== false
    return this.netCall(() => net.refresh!({ chats, messagesPerChat, wait }))
  }

  private async mBackfill(ctx: ClientCtx, params: Record<string, unknown>): Promise<unknown> {
    const chat = await this.resolveChat(ctx, params.chat)
    await this.requireReadable(ctx, chat)
    const net = this.requireNet()
    if (!net.backfill) throw new HubError("unavailable", "the network adapter cannot backfill history")
    const count = typeof params.count === "number" ? params.count : undefined
    const wait = params.wait !== false
    return this.netCall(() => net.backfill!(chat.id, { count, wait }))
  }

  private mTokenCreate(ctx: ClientCtx, params: Record<string, unknown>): unknown {
    this.requireHuman(ctx)
    const name = params.profile
    if (typeof name !== "string" || name.length === 0) {
      throw new HubError("bad_request", "profile required")
    }
    if (name === "human" || !(name in this.rawProfiles)) {
      throw new HubError("bad_request", `unknown profile ${JSON.stringify(name)}`)
    }
    // Force resolution now so a broken profile cannot mint a token.
    this.profileFor(name)
    const t = this.tokens.create(name)
    return { id: t.id, token: t.token, profile: name }
  }

  private mTokenRevoke(ctx: ClientCtx, params: Record<string, unknown>): unknown {
    this.requireHuman(ctx)
    const id = params.id
    if (typeof id !== "string") throw new HubError("bad_request", "id required")
    if (!this.tokens.revoke(id)) throw new HubError("not_found", `unknown token ${id}`)
    return { ok: true }
  }

  /**
   * The profiles, with what each of them may see.
   *
   * The read capabilities come from the profile configuration. The group
   * count comes from the directory store tables, so a surface that lists the
   * accounts also learns how much of the directory each account can reach.
   */
  private async mProfilesList(ctx: ClientCtx): Promise<unknown> {
    this.requireHuman(ctx)
    const out: unknown[] = []
    const net = this.net
    let groups: unknown[] | null = null
    if (net?.groups) {
      try {
        groups = await this.netCall(() => net.groups!({ limit: 1000 }))
      } catch {
        // The directory is not readable: the profiles list stays without it.
      }
    }
    for (const name of Object.keys(this.rawProfiles)) {
      const p = this.profileFor(name)
      out.push({
        name: p.name,
        readChats: p.readChats,
        readWindowDays: p.readWindowDays,
        readFields: p.readFields,
        draftChats: p.draftChats,
        // The number of groups this profile may reach. A profile that reads
        // no chat reaches no group; one that reads everything reaches them
        // all.
        groupCount: groups === null ? undefined : groups.filter((g) => {
          const group = g as { jid?: string; name?: string }
          return canRead(p, { id: group.jid ?? "", name: group.name ?? "" })
        }).length,
      })
    }
    return out
  }
}
