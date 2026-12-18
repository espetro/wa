// NDJSON client for the wa hub unix socket (docs/PROTOCOL.md).

import { readFileSync } from "node:fs"
import { connect, type Socket } from "node:net"
import { DEFAULT_PROFILE, socketPath, tokenPath } from "./paths.ts"
import { hubAddrPath, hubHandshake, readHubAddr, type HubAddr } from "../hubaddr.ts"
import { isWindows } from "../platform.ts"

export type HubErrorCode = "denied" | "bad_request" | "unavailable" | "not_found" | "internal"

export interface HubErrorShape {
  code: string
  message: string
}

export class HubError extends Error {
  code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "HubError"
    this.code = code
  }

  get exitCode(): number {
    if (this.code === "denied") return 2
    if (this.code === "unavailable") return 3
    return 1
  }
}

export function isHubError(e: unknown): e is HubError {
  return e instanceof HubError
}

export interface HubClientOptions {
  socket?: string
  token?: string
  profile?: string
  timeoutMs?: number
  /**
   * The TCP endpoint on Windows.
   *
   * It is read from the address file when it is not given, and it is null
   * when the daemon has published nothing.
   */
  addr?: HubAddr | null
  /**
   * Use the loopback TCP transport even when the platform is not Windows.
   *
   * Windows has no unix socket in the compiled runtime, so the client there
   * always speaks TCP. This option says the same thing on another host, so
   * the Windows path is testable everywhere.
   */
  tcp?: boolean
}

export interface TcpClientOptions {
  /** The published endpoint: the host, the port and the transport token. */
  addr: HubAddr
  /** How long to wait for the connection. Default 15000. */
  timeoutMs?: number
}

/**
 * The loopback TCP client.
 *
 * The compiled runtime has no unix socket on Windows, so the client dials
 * the port the daemon published and presents the transport token as the first
 * line of the connection. The daemon's NDJSON framing starts after that
 * line, so the framing does not change.
 */
export class TcpClient {
  private addr: HubAddr
  private timeoutMs: number
  private sock: Socket | null = null
  private connecting: Promise<Socket> | null = null

  constructor(opts: TcpClientOptions) {
    this.addr = opts.addr
    this.timeoutMs = opts.timeoutMs ?? 15_000
  }

  /** The endpoint this client dials. */
  get endpoint(): HubAddr {
    return this.addr
  }

  connect(): Promise<Socket> {
    if (this.sock) return Promise.resolve(this.sock)
    if (this.connecting) return this.connecting
    this.connecting = new Promise<Socket>((resolve, reject) => {
      const where = `${this.addr.host}:${this.addr.port}`
      const sock = connect({ host: this.addr.host, port: this.addr.port })
      sock.setEncoding("utf8")
      let settled = false
      const fail = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.connecting = null
        reject(new HubError("unavailable", `cannot reach hub at ${where}: ${err.message}`))
      }
      const timer = setTimeout(() => fail(new Error("timeout")), this.timeoutMs)
      sock.once("error", fail)
      sock.once("connect", () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.sock = sock
        this.connecting = null
        // The transport token is the access control on Windows: it opens the
        // connection, and the NDJSON framing starts after this line.
        sock.write(hubHandshake(this.addr.token) + "\n")
        resolve(sock)
      })
    })
    return this.connecting
  }

  close(): void {
    const sock = this.sock
    this.sock = null
    sock?.destroy()
  }
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface RpcResponse {
  id?: number | string | null
  result?: unknown
  error?: { code?: unknown; message?: unknown } | string
}

/** Read `$WA_TOKEN` if set, else the profile's token file. */
export function readToken(profile: string = DEFAULT_PROFILE): string {
  const envToken = process.env.WA_TOKEN
  if (envToken && envToken.trim()) return envToken.trim()
  const file = tokenPath(profile)
  try {
    return readFileSync(file, "utf8").trim()
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    throw new HubError("denied", `no token for profile ${JSON.stringify(profile)} at ${file}: ${reason}`)
  }
}

/** True when the hub answers on its published TCP endpoint. */
export async function probeHubEndpoint(timeoutMs = 500): Promise<boolean> {
  const addr = readHubAddr()
  if (!addr) return false
  const client = new TcpClient({ addr, timeoutMs })
  try {
    const sock = await client.connect()
    sock.destroy()
    return true
  } catch {
    return false
  }
}

export class HubClient {
  private path: string
  private token: string
  private timeoutMs: number
  private sock: Socket | null = null
  private buf = ""
  private nextId = 0
  private pending = new Map<number, Pending>()
  private connecting: Promise<Socket> | null = null
  private eventHandlers: ((ev: Record<string, unknown>) => void)[] = []
  private closeHandlers: ((err: Error) => void)[] = []
  private closeError: Error | null = null
  private closed = false
  private windows: boolean
  private addr: HubAddr | null

  constructor(opts: HubClientOptions = {}) {
    this.path = opts.socket ?? socketPath()
    this.token = opts.token ?? readToken(opts.profile ?? DEFAULT_PROFILE)
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.windows = opts.tcp ?? isWindows()
    this.addr = opts.addr !== undefined ? opts.addr : this.windows ? readHubAddr() : null
  }

  private connect(): Promise<Socket> {
    if (this.closed) return Promise.reject(new HubError("unavailable", "client is closed"))
    if (this.sock) return Promise.resolve(this.sock)
    if (this.connecting) return this.connecting
    if (this.windows) {
      // Windows: the daemon publishes a loopback TCP endpoint in an address
      // file; there is no unix socket to connect to.
      if (!this.addr) {
        return Promise.reject(
          new HubError("unavailable", `the hub has published no address; ${hubAddrPath()} is missing`),
        )
      }
      const tcp = new TcpClient({ addr: this.addr, timeoutMs: this.timeoutMs })
      this.connecting = tcp.connect().then(
        (sock) => {
          // The socket is this client's connection: requests are written to it
          // and closing the client has to close it, otherwise the process
          // keeps a handle open and never exits.
          this.sock = sock
          sock.setEncoding("utf8")
          sock.on("data", (chunk: string) => this.onData(chunk))
          sock.on("error", (err) => this.handleClose(new HubError("unavailable", `hub socket error: ${err.message}`)))
          sock.on("close", () => this.handleClose(new HubError("unavailable", "hub closed the connection")))
          return sock
        },
        (err: Error) => {
          this.connecting = null
          throw err
        },
      )
      return this.connecting
    }
    this.connecting = new Promise<Socket>((resolve, reject) => {
      const sock = connect({ path: this.path })
      sock.setEncoding("utf8")
      const fail = (err: Error) => {
        this.connecting = null
        reject(new HubError("unavailable", `cannot reach hub at ${this.path}: ${err.message}`))
      }
      sock.once("error", fail)
      sock.once("connect", () => {
        this.sock = sock
        this.connecting = null
        sock.on("data", (chunk: string) => this.onData(chunk))
        sock.on("error", (err) => this.handleClose(new HubError("unavailable", `hub socket error: ${err.message}`)))
        sock.on("close", () => this.handleClose(new HubError("unavailable", "hub closed the connection")))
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
      if (line.trim()) this.onLine(line)
      nl = this.buf.indexOf("\n")
    }
  }

  private onLine(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== "object") return
    const msg = parsed as RpcResponse
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error !== undefined && msg.error !== null) {
        const code = typeof msg.error === "object" && typeof msg.error.code === "string" ? msg.error.code : "internal"
        const message =
          typeof msg.error === "object" && typeof msg.error.message === "string"
            ? msg.error.message
            : String(msg.error)
        p.reject(new HubError(code, message))
      } else {
        p.resolve(msg.result)
      }
      return
    }
    const ev = msg as unknown as Record<string, unknown>
    for (const fn of [...this.eventHandlers]) fn(ev)
  }

  private handleClose(err: Error) {
    if (this.closeError) return
    this.closeError = err
    const sock = this.sock
    this.sock = null
    this.buf = ""
    for (const [id, p] of this.pending) {
      this.pending.delete(id)
      clearTimeout(p.timer)
      p.reject(err)
    }
    sock?.destroy()
    for (const fn of this.closeHandlers.splice(0)) fn(err)
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.connect().then(
      () =>
        new Promise<unknown>((resolve, reject) => {
          const id = ++this.nextId
          const timer = setTimeout(() => {
            this.pending.delete(id)
            reject(new HubError("unavailable", `timeout calling ${method}`))
          }, this.timeoutMs)
          this.pending.set(id, { resolve, reject, timer })
          this.sock?.write(JSON.stringify({ id, method, params, auth: this.token }) + "\n")
        }),
    )
  }

  /** Subscribe to hub events; resolves after the subscribe ack. */
  async subscribe(events: string[] | undefined, onEvent: (ev: Record<string, unknown>) => void): Promise<void> {
    await this.connect()
    const id = ++this.nextId
    const params: Record<string, unknown> = events && events.length > 0 ? { events } : {}
    // Register the handler before the request goes out. A hub may answer the
    // ack and push events in the same write, and one socket read then delivers
    // both lines before the ack promise settles. Registering afterwards loses
    // those events.
    this.eventHandlers.push(onEvent)
    try {
      await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new HubError("unavailable", "timeout calling subscribe"))
        }, this.timeoutMs)
        this.pending.set(id, { resolve, reject, timer })
        this.sock?.write(JSON.stringify({ id, method: "subscribe", params, auth: this.token }) + "\n")
      })
    } catch (err) {
      const index = this.eventHandlers.indexOf(onEvent)
      if (index >= 0) this.eventHandlers.splice(index, 1)
      throw err
    }
  }

  onClose(fn: (err: Error) => void): void {
    // A hub can close the connection right after the subscribe ack, before
    // the caller registers onClose; deliver the close instead of hanging.
    if (this.closeError) {
      fn(this.closeError)
      return
    }
    this.closeHandlers.push(fn)
  }

  close(): void {
    this.closed = true
    this.handleClose(new HubError("unavailable", "client closed"))
  }
}
