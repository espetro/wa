import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Socket } from "node:net"
import { Daemon, type DaemonOptions } from "../../src/daemon/daemon.ts"
import { TcpTransport } from "../../src/daemon/transport.ts"
import { hubHandshake, readHubAddr } from "../../src/hubaddr.ts"
import type {
  ChatSummary,
  NetEvent,
  NetMessage,
  NetworkCapabilities,
  NetworkPort,
} from "../../src/ports.ts"
import type { HealthState } from "../../src/health.ts"
import { netHealthFor } from "../health-fixtures.ts"
import type { RawProfile } from "../../src/profile.ts"

export const FAMILY = { id: "1@g.us", name: "family-x" }
export const BOSS = { id: "2@s.whatsapp.net", name: "boss" }

export const TEST_PROFILES: Record<string, RawProfile> = {
  reader: { read: { chats: ["family-*"], fields: ["text", "time", "sender"] } },
  drafter: { extends: "reader", draft: { chats: ["family-*"] } },
}

export class FakeNet implements NetworkPort {
  id = "wa"
  connected = true
  loggedOut = false
  /** The live link fact: the store holds a linked device. Undefined is unknown. */
  paired: boolean | undefined = undefined
  capabilities: NetworkCapabilities = { send: true, reply: true, markRead: true }
  chatsList: ChatSummary[] = []
  messagesList: NetMessage[] = []
  searchResults: NetMessage[] = []
  sent: { chat: string; text: string; replyTo?: string }[] = []
  readMarks: { chat: string; read: boolean }[] = []
  pinCalls: { chat: string; pinned: boolean }[] = []
  deleteCalls: { chat: string; ids: string[]; mode: "me" | "everyone" }[] = []
  refreshCalls: { chats?: number; messagesPerChat?: number; wait?: boolean }[] = []
  backfillCalls: { chat: string; count?: number; wait?: boolean }[] = []
  failNextSend = false
  syncCalls = 0
  /** When set, `health()` reports this state (an adapter without it falls back to `status`). */
  healthState: HealthState | null = null
  /** The optional auth methods; unset means the adapter cannot link or unlink. */
  authState?: NetworkPort["authState"]
  authLogin?: NetworkPort["authLogin"]
  authLogout?: NetworkPort["authLogout"]
  private queue: NetEvent[] = []
  private waiters: Array<() => void> = []
  private genDone = false

  status() {
    return Promise.resolve({
      connected: this.connected,
      capabilities: this.capabilities,
      loggedOut: this.loggedOut,
      paired: this.paired,
    })
  }
  get health() {
    const state = this.healthState
    return state ? () => Promise.resolve(netHealthFor(state)) : undefined
  }
  chats(opts?: { limit?: number }) {
    const list = opts?.limit !== undefined ? this.chatsList.slice(0, opts.limit) : this.chatsList
    return Promise.resolve(list)
  }
  messages(chat: string, opts?: { limit?: number; before?: string }) {
    void opts
    return Promise.resolve(this.messagesList.filter((m) => m.chat === chat))
  }
  search(query: string, opts?: { chat?: string; limit?: number }) {
    void opts
    return Promise.resolve(this.searchResults.filter((m) => m.text.includes(query)))
  }
  send(chat: string, text: string, opts?: { replyTo?: string }) {
    if (this.failNextSend) {
      this.failNextSend = false
      return Promise.reject(new Error("sidecar exploded"))
    }
    this.sent.push({ chat, text, replyTo: opts?.replyTo })
    return Promise.resolve()
  }
  markRead(chat: string, read: boolean) {
    this.readMarks.push({ chat, read })
    return Promise.resolve()
  }
  sync() {
    this.syncCalls++
    return Promise.resolve({ synced: true, failed: [] })
  }
  pinChat(chat: string, pinned: boolean) {
    this.pinCalls.push({ chat, pinned })
    return Promise.resolve()
  }
  deleteMessages(chat: string, ids: string[], mode: "me" | "everyone") {
    this.deleteCalls.push({ chat, ids, mode })
    return Promise.resolve({ ok: true, deleted: ids, failed: [] })
  }
  refresh(opts?: { chats?: number; messagesPerChat?: number; wait?: boolean }) {
    this.refreshCalls.push(opts ?? {})
    return Promise.resolve({ state: "requested" })
  }
  backfill(chat: string, opts?: { count?: number; wait?: boolean }) {
    this.backfillCalls.push({ chat, ...(opts ?? {}) })
    return Promise.resolve({ state: "requested" })
  }
  close() {
    this.genDone = true
    this.flush()
    return Promise.resolve()
  }
  push(e: NetEvent) {
    this.queue.push(e)
    this.flush()
  }
  private flush() {
    for (const w of this.waiters.splice(0)) w()
  }
  async *events(): AsyncIterable<NetEvent> {
    for (;;) {
      if (this.genDone) return
      const ev = this.queue.shift()
      if (ev) {
        yield ev
        continue
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }
}

export interface Rig {
  dir: string
  stateDir: string
  /** The endpoint file the daemon publishes its loopback endpoint in. */
  addrFile: string
  net: FakeNet
  daemon: Daemon
  humanToken: string
}

export async function setup(over: Partial<DaemonOptions> = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "wa-daemon-test-"))
  const stateDir = join(dir, "state")
  const addrFile = join(dir, "run", "hub.addr")
  const net = new FakeNet()
  net.chatsList = [
    { chat: FAMILY.id, name: FAMILY.name, group: true, unread: 2, mentioned: false, pinned: false, archived: false, lastTime: 100, preview: "hey" },
    { chat: BOSS.id, name: BOSS.name, group: false, unread: 0, mentioned: false, pinned: false, archived: false, lastTime: 90, preview: "yo" },
  ]
  net.messagesList = [
    {
      id: "m1",
      chat: FAMILY.id,
      chatName: FAMILY.name,
      sender: "15550000001@s.whatsapp.net",
      fromMe: false,
      text: "family secret text",
      time: 1_700_000_000,
      hasMedia: false,
    },
    {
      id: "m2",
      chat: BOSS.id,
      chatName: BOSS.name,
      sender: BOSS.id,
      fromMe: false,
      text: "boss text",
      time: 1_700_000_001,
      hasMedia: false,
    },
  ]
  const daemon = await Daemon.create({
    transport: new TcpTransport(),
    endpoint: addrFile,
    network: async () => net,
    profiles: TEST_PROFILES,
    stateDir,
    reconnectMs: 5,
    directoryTtlMs: 0,
    ...over,
  })
  await daemon.listen()
  const humanToken = readFileSync(join(stateDir, "human.token"), "utf8").trim()
  return { dir, stateDir, addrFile, net, daemon, humanToken }
}

export async function teardown(rig: Rig): Promise<void> {
  await rig.daemon.close()
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class Client {
  private sock: Socket
  private buf = ""
  private seq = 0
  private pending = new Map<number, Pending>()
  private eventWaiters: Array<{ resolve: (v: unknown) => void; timer: ReturnType<typeof setTimeout> }> = []
  private events: unknown[] = []
  private closedFlag = false

  private constructor(sock: Socket) {
    this.sock = sock
    sock.on("data", (chunk: Buffer | string) => {
      this.buf += chunk.toString("utf8")
      for (;;) {
        const idx = this.buf.indexOf("\n")
        if (idx < 0) break
        const line = this.buf.slice(0, idx)
        this.buf = this.buf.slice(idx + 1)
        if (!line) continue
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (typeof msg.event === "string") {
          this.pushEvent(msg)
        } else {
          const p = this.pending.get(msg.id as number)
          if (p) {
            this.pending.delete(msg.id as number)
            clearTimeout(p.timer)
            if (msg.error) {
              const err = msg.error as { code: string; message: string }
              p.reject(Object.assign(new Error(err.message), { code: err.code }))
            } else {
              p.resolve(msg.result)
            }
          }
        }
      }
    })
  }

  /**
   * Connect to the daemon over its published endpoint.
   *
   * The endpoint file names the port and the transport token: the token opens
   * the connection and the NDJSON framing starts after it.
   */
  static async connect(addrFile: string): Promise<Client> {
    const addr = readHubAddr(addrFile)
    assert.ok(addr, `the daemon published no readable endpoint at ${addrFile}`)
    const sock = connect({ host: addr.host, port: addr.port })
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", resolve)
      sock.once("error", reject)
    })
    sock.write(hubHandshake(addr.token) + "\n")
    const answer = await new Promise<string>((resolve, reject) => {
      let buf = ""
      const onData = (chunk: Buffer | string): void => {
        buf += chunk.toString("utf8")
        const idx = buf.indexOf("\n")
        if (idx < 0) return
        sock.off("data", onData)
        resolve(buf.slice(0, idx).trim())
      }
      sock.on("data", onData)
      sock.once("error", reject)
    })
    assert.equal(answer, "ok", "the daemon refused the transport token")
    return new Client(sock)
  }

  private pushEvent(msg: Record<string, unknown>): void {
    const w = this.eventWaiters.shift()
    if (w) {
      clearTimeout(w.timer)
      w.resolve(msg)
    } else {
      this.events.push(msg)
    }
  }

  request(method: string, params: Record<string, unknown> = {}, token?: string): Promise<unknown> {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timeout waiting for ${method}`))
      }, 5000)
      this.pending.set(id, { resolve, reject, timer })
      const msg: Record<string, unknown> = { id, method, params }
      if (token !== undefined) msg.auth = token
      msg.surface = this.surface
      this.sock.write(JSON.stringify(msg) + "\n")
    })
  }

  /** The surface this client claims: the daemon resolves the mode per surface. */
  surface: "tui" | "cli" | "mcp" = "cli"

  /** Wait for the next server-pushed event line. */
  nextEvent(timeoutMs = 2000): Promise<Record<string, unknown>> {
    const queued = this.events.shift() as Record<string, unknown> | undefined
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for event")), timeoutMs)
      this.eventWaiters.push({
        resolve: (v) => resolve(v as Record<string, unknown>),
        timer,
      })
    })
  }

  close(): void {
    if (this.closedFlag) return
    this.closedFlag = true
    this.sock.destroy()
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error("connection closed"))
    }
    this.pending.clear()
    for (const w of this.eventWaiters) {
      clearTimeout(w.timer)
      w.resolve({ event: "__closed__" })
    }
    this.eventWaiters = []
  }
}

export async function expectCode(p: Promise<unknown>, code: string): Promise<Error & { code: string }> {
  try {
    await p
  } catch (e) {
    const err = e as Error & { code: string }
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`)
    return err
  }
  assert.fail(`expected error ${code}, request succeeded`)
}

export function auditLines(stateDir: string): Record<string, unknown>[] {
  try {
    return readFileSync(join(stateDir, "audit.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  } catch {
    return []
  }
}

export function netMessage(over: Partial<NetMessage> = {}): NetMessage {
  return {
    id: "mx",
    chat: FAMILY.id,
    chatName: FAMILY.name,
    sender: "15550000001@s.whatsapp.net",
    fromMe: false,
    text: "hello",
    time: 1_700_000_000,
    hasMedia: false,
    ...over,
  }
}
