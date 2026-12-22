// NDJSON client for the wa hub (docs/PROTOCOL.md).
//
// One transport everywhere: the daemon publishes a loopback TCP endpoint in
// an endpoint file, and the client dials it and presents the transport token.

import { readFileSync } from "node:fs"
import { connect, type Socket } from "node:net"
import { DEFAULT_PROFILE, tokenPath } from "./paths.ts"
import {
  TRANSPORT_DENIED,
  TRANSPORT_OK,
  hubAddrPath,
  hubHandshake,
  readEndpointFile,
  readHubAddr,
  type HubAddr,
} from "../hubaddr.ts"

export type HubErrorCode = "denied" | "bad_request" | "unavailable" | "not_found" | "internal"

export interface HubErrorShape {
  code: string
  message: string
}

/**
 * Why a transport failed.
 *
 * `denied` means the endpoint answered and refused the transport token: the
 * port belongs to something that is not wa. Every other reason means the
 * endpoint did not answer at all.
 */
export type TransportFailure = "denied" | "unreachable" | "unknown"

export class HubError extends Error {
  code: string
  /** Why the transport failed, when the failure came from the transport. */
  reason?: TransportFailure

  constructor(code: string, message: string, reason?: TransportFailure) {
    super(message)
    this.name = "HubError"
    this.code = code
    this.reason = reason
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
  /**
   * The published endpoint file.
   *
   * The name is left over from the unix socket days: the value is the path
   * of the file the daemon publishes its loopback endpoint in.
   */
  socket?: string
  token?: string
  profile?: string
  timeoutMs?: number
  /**
   * The surface this client is: `tui`, `cli` or `mcp`.
   *
   * The daemon resolves the interaction mode per surface, so a client has to
   * say which one it is. The CLI is `cli` unless the caller says otherwise.
   */
  surface?: "tui" | "cli" | "mcp"
  /**
   * The published endpoint, when the caller already read it.
   *
   * It is null when the daemon has published nothing yet, and undefined when
   * the client should read the endpoint file itself. A null endpoint is read
   * from the file as well: the file is the only source of truth.
   */
  addr?: HubAddr | null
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
 * The client dials the port the daemon published and presents the transport
 * token as the first line of the connection. The daemon answers `ok` when the
 * token was accepted and `denied` when it was not; the NDJSON framing starts
 * after that, so the framing does not change.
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
      const fail = (err: Error, reason: TransportFailure = "unknown") => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.connecting = null
        try {
          sock.destroy()
        } catch {
          // best effort
        }
        reject(new HubError("unavailable", `cannot reach hub at ${where}: ${err.message}`, reason))
      }
      // The whole handshake is bounded: a port that accepts but never
      // answers must not hang the caller.
      const timer = setTimeout(() => fail(new Error("timeout"), "unreachable"), this.timeoutMs)
      sock.once("error", (err: Error) => fail(err, "unreachable"))
      sock.once("connect", () => {
        if (settled) return
        // The transport token is the access control: it opens the connection,
        // and the NDJSON framing starts after this line.
        sock.write(hubHandshake(this.addr.token) + "\n")
      })
      let buf = ""
      const onData = (chunk: string): void => {
        if (settled) return
        buf += chunk
        const idx = buf.indexOf("\n")
        if (idx < 0) return
        const line = buf.slice(0, idx).trim()
        if (line === TRANSPORT_OK) {
          settled = true
          clearTimeout(timer)
          this.sock = sock
          this.connecting = null
          resolve(sock)
          return
        }
        // Anything else is a refusal: the endpoint is not wa, or the token is
        // wrong. Either way the connection is of no use.
        fail(
          new Error(line === TRANSPORT_DENIED ? "the transport token was refused" : `the endpoint answered ${JSON.stringify(line)}`),
          line === TRANSPORT_DENIED ? "denied" : "unknown",
        )
      }
      sock.on("data", onData)
      sock.once("close", () => {
        if (!settled) fail(new Error("the endpoint closed the connection"), "unreachable")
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

export class HubClient {
  /** The account this client acts as. */
  readonly profile: string
  /** The surface this client is: the daemon resolves the mode per surface. */
  readonly surface: "tui" | "cli" | "mcp"
  private endpointFile: string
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
  private addrGiven: boolean
  private addr: HubAddr | null

  constructor(opts: HubClientOptions = {}) {
    this.profile = opts.profile ?? DEFAULT_PROFILE
    this.surface = opts.surface ?? "cli"
    this.endpointFile = opts.socket ?? hubAddrPath()
    this.token = opts.token ?? readToken(this.profile)
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.addrGiven = opts.addr !== undefined && opts.addr !== null
    this.addr = opts.addr ?? null
  }

  /** The bearer token this client presents to the hub. */
  get bearer(): string {
    return this.token
  }

  /** The endpoint file this client reads. */
  get endpointPath(): string {
    return this.endpointFile
  }

  /** The message a client gives when it cannot use the published endpoint. */
  private endpointError(): HubError {
    const file = readEndpointFile(this.endpointFile)
    if (file.kind === "missing") {
      return new HubError(
        "unavailable",
        `the hub has published no endpoint; ${this.endpointFile} is missing. Start the daemon with: wa daemon start`,
      )
    }
    if (file.kind === "unreadable") {
      return new HubError(
        "unavailable",
        `the hub endpoint file ${this.endpointFile} cannot be read: ${file.reason}. Run: wa doctor`,
      )
    }
    const where = `${file.addr.host}:${file.addr.port}`
    return new HubError(
      "unavailable",
      `the hub endpoint published at ${this.endpointFile} (${where}) is not answering. Repair it with: wa daemon stop && wa daemon start`,
    )
  }

  private connect(): Promise<Socket> {
    if (this.closed) return Promise.reject(new HubError("unavailable", "client is closed"))
    if (this.sock) return Promise.resolve(this.sock)
    if (this.connecting) return this.connecting
    const addr = this.addrGiven ? this.addr : readHubAddr(this.endpointFile)
    if (!addr) {
      return Promise.reject(this.endpointError())
    }
    const tcp = new TcpClient({ addr, timeoutMs: this.timeoutMs })
    this.connecting = tcp.connect().then(
      (sock) => {
        // The connection is this client's connection: requests are written to
        // it and closing the client has to close it, otherwise the process
        // keeps a handle open and never exits.
        this.sock = sock
        sock.on("data", (chunk: string) => this.onData(chunk))
        sock.on("error", (err) => this.handleClose(new HubError("unavailable", `hub connection error: ${err.message}`)))
        sock.on("close", () => this.handleClose(new HubError("unavailable", "hub closed the connection")))
        return sock
      },
      (err: Error) => {
        this.connecting = null
        throw this.transportFailure(err)
      },
    )
    return this.connecting
  }

  /**
   * The message a client gives when the published endpoint cannot be used.
   *
   * The path it looked at is named, and so is the command that repairs the
   * state. A bare "connection refused" is not an answer a user can act on.
   */
  private transportFailure(err: Error): HubError {
    if (err instanceof HubError && err.reason === "denied") {
      return new HubError(
        "unavailable",
        `the hub endpoint published at ${this.endpointFile} refused the transport token: the port belongs to something that is not wa. Repair it with: wa daemon stop && wa daemon start`,
        "denied",
      )
    }
    const file = readEndpointFile(this.endpointFile)
    const where = file.kind === "published" ? ` (${file.addr.host}:${file.addr.port})` : ""
    const detail = err.message
    return new HubError(
      "unavailable",
      `the hub endpoint published at ${this.endpointFile}${where} is not answering: ${detail}. Repair it with: wa daemon stop && wa daemon start`,
      "unreachable",
    )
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
          // The surface travels with the request: the daemon resolves the
          // interaction mode per surface, so it has to know which one this is.
          this.sock?.write(
            JSON.stringify({ id, method, params, auth: this.token, surface: this.surface }) + "\n",
          )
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
