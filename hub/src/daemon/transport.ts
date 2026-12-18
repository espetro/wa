// The transport: the daemon's only I/O edge.
//
// One transport everywhere: a loopback TCP endpoint. The daemon binds
// 127.0.0.1 on a free port and publishes the host, the port and a transport
// token in an endpoint file. Every connection presents the token as its first
// line; the NDJSON framing starts after it, so the framing does not change.
//
// There is no socket path any more. A socket file can be deleted under a live
// listener, and then every connect fails while the process still looks
// healthy. A published port has no such failure mode.

import { dirname } from "node:path"
import { connect, createServer } from "node:net"
import type { Server, Socket } from "node:net"
import { randomBytes } from "node:crypto"
import { chmodSecure, mkdirSecure } from "../platform.ts"
import {
  TRANSPORT_DENIED,
  TRANSPORT_OK,
  parseHandshake,
  readHubAddr,
  removeHubAddr,
  tokensEqual,
  writeHubAddr,
} from "../hubaddr.ts"

export interface Conn {
  /** Write one NDJSON line (the transport appends the newline). */
  send(data: string): void
  onLine(cb: (line: string) => void): void
  onClose(cb: () => void): void
  close(): void
}

export interface Transport {
  /** The endpoint to serve; the transport decides what that means. */
  listen(endpoint: string): Promise<void>
  onConnection(cb: (conn: Conn) => void): void
  close(): Promise<void>
}

class SocketConn implements Conn {
  private socket: Socket
  private buf = ""
  private lineCbs: Array<(line: string) => void> = []
  private closeCbs: Array<() => void> = []
  private closedFlag = false

  /**
   * @param ownsData when false the owner feeds the bytes with push(), which
   *   the TCP transport needs: it reads a handshake line before the daemon
   *   ever sees the connection.
   */
  constructor(socket: Socket, ownsData = true) {
    this.socket = socket
    if (ownsData) {
      socket.on("data", (chunk: Buffer | string) => this.push(chunk.toString("utf8")))
    }
    const onEnd = () => {
      if (this.closedFlag) return
      this.closedFlag = true
      for (const cb of this.closeCbs) cb()
    }
    socket.on("close", onEnd)
    socket.on("error", () => {})
  }

  /**
   * Deliver bytes, either from the socket or from the owner of a connection
   * that read its handshake first.
   */
  push(text: string): void {
    this.buf += text
    for (;;) {
      const idx = this.buf.indexOf("\n")
      if (idx < 0) break
      const line = this.buf.slice(0, idx).replace(/\r$/, "")
      this.buf = this.buf.slice(idx + 1)
      if (line.length > 0) {
        for (const cb of this.lineCbs) cb(line)
      }
    }
  }

  send(data: string): void {
    if (this.closedFlag) return
    this.socket.write(data + "\n")
  }

  onLine(cb: (line: string) => void): void {
    this.lineCbs.push(cb)
  }

  onClose(cb: () => void): void {
    this.closeCbs.push(cb)
  }

  close(): void {
    this.closedFlag = true
    this.socket.destroy()
  }
}

export interface TcpTransportOptions {
  /**
   * The bearer token clients must present.
   *
   * A TCP port has no 0600 mode, so this token plus the per-user state
   * directory is the access control. A random one is made when it is not
   * given.
   */
  token?: string
  /** The interface to bind. Default 127.0.0.1: only this user can reach it. */
  host?: string
  /** How long a connection may take to present the token. Default 5000. */
  handshakeTimeoutMs?: number
  /** How many times a failed bind is retried. Default 5. */
  maxBindAttempts?: number
  /** Where a refused connection is logged. Default: stderr. */
  log?: (line: string) => void
}

/**
 * The loopback TCP transport.
 *
 * The daemon binds 127.0.0.1 on an ephemeral port and publishes the port and
 * its token in an endpoint file. A client presents the token as the first
 * line of the connection; a connection without the right token is refused
 * and logged.
 */
export class TcpTransport implements Transport {
  private server: Server | null = null
  private conns = new Set<SocketConn>()
  private cbs: Array<(conn: Conn) => void> = []
  private opts: TcpTransportOptions
  private token: string
  private addrFile: string | null = null

  constructor(opts: TcpTransportOptions = {}) {
    this.opts = opts
    this.token = opts.token ?? randomBytes(32).toString("hex")
  }

  /** The token this transport serves; it is published in the endpoint file. */
  get bearerToken(): string {
    return this.token
  }

  onConnection(cb: (conn: Conn) => void): void {
    this.cbs.push(cb)
  }

  async listen(endpoint: string): Promise<void> {
    this.addrFile = endpoint
    // Two daemons must never share an endpoint. The port is ephemeral, so
    // two daemons never share one; a published endpoint that is still alive
    // means a daemon is running and this one must not take it over.
    const published = readHubAddr(endpoint)
    if (published && (await isLive(published.host, published.port))) {
      throw new Error(`hub endpoint ${published.host}:${published.port} is already in use`)
    }
    const attempts = Math.max(1, this.opts.maxBindAttempts ?? 5)
    let lastError = "unknown error"
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await this.bind(endpoint)
        return
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        this.log(`the loopback bind failed (attempt ${attempt}/${attempts}): ${lastError}`)
        if (attempt < attempts) await sleep(100)
      }
    }
    throw new Error(`the hub could not bind a loopback port after ${attempts} attempts: ${lastError}`)
  }

  /** Bind one ephemeral port and publish it. */
  private bind(endpoint: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const server = createServer((socket: Socket) => {
        this.accept(socket)
      })
      const onError = (err: Error): void => {
        server.removeListener("listening", onListening)
        try {
          server.close()
        } catch {
          // best effort
        }
        reject(err)
      }
      const onListening = (): void => {
        server.removeListener("error", onError)
        const address = server.address()
        const port = address && typeof address === "object" ? address.port : 0
        if (!Number.isInteger(port) || port <= 0) {
          onError(new Error("the hub could not bind a loopback port"))
          return
        }
        try {
          const dir = dirname(endpoint)
          mkdirSecure(dir)
          chmodSecure(dir, 0o700)
          writeHubAddr(endpoint, { host: this.opts.host ?? "127.0.0.1", port, token: this.token })
        } catch (e) {
          onError(e instanceof Error ? e : new Error(String(e)))
          return
        }
        // A later error must not take the process down: the server is up.
        server.on("error", (err: Error) => this.log(`the endpoint failed: ${err.message}`))
        this.server = server
        resolve()
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(0, this.opts.host ?? "127.0.0.1")
    })
  }

  private accept(socket: Socket): void {
    let buf = ""
    let conn: SocketConn | null = null
    let done = false
    const timer = setTimeout(() => finish(false, "no transport token before the handshake timeout"), this.opts.handshakeTimeoutMs ?? 5000)
    const onData = (chunk: Buffer | string): void => {
      if (conn !== null) {
        conn.push(chunk.toString("utf8"))
        return
      }
      buf += chunk.toString("utf8")
      const idx = buf.indexOf("\n")
      if (idx < 0) return
      const line = buf.slice(0, idx).replace(/\r$/, "")
      const rest = buf.slice(idx + 1)
      const token = parseHandshake(line)
      finish(token !== null && tokensEqual(token, this.token), "", rest)
    }
    const finish = (ok: boolean, detail = "", rest = ""): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (!ok) {
        // The token is the access control: the connection is refused, and the
        // refusal is logged so an unknown process on the port is visible.
        this.log(`refused a connection: ${detail || "the transport token was missing or wrong"}`)
        try {
          socket.write(TRANSPORT_DENIED + "\n")
        } catch {
          // best effort
        }
        socket.destroy()
        return
      }
      const created = new SocketConn(socket, false)
      conn = created
      this.conns.add(created)
      socket.on("close", () => this.conns.delete(created))
      try {
        // The answer to the handshake tells the client that the token was
        // accepted. It is not part of the NDJSON framing: a client ignores it.
        socket.write(TRANSPORT_OK + "\n")
      } catch {
        // best effort
      }
      for (const cb of this.cbs) cb(created)
      // The bytes that arrived with the handshake belong to the daemon's
      // framing, so they are delivered once the connection is handed over.
      if (rest.length > 0) created.push(rest)
    }
    socket.on("data", onData)
    socket.on("error", () => finish(false, "the connection failed"))
    socket.on("close", () => finish(false, "the connection closed before the handshake"))
  }

  async close(): Promise<void> {
    for (const c of this.conns) c.close()
    this.conns.clear()
    const s = this.server
    this.server = null
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
    if (this.addrFile) {
      removeHubAddr(this.addrFile)
      this.addrFile = null
    }
  }

  private log(line: string): void {
    const write = this.opts.log ?? ((text: string) => {
      try {
        process.stderr.write(`wa hub: ${text}\n`)
      } catch {
        // best effort
      }
    })
    write(line)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** True when something accepts connections on the endpoint. */
function isLive(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const sock = connect({ host, port })
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {
        // best effort
      }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    sock.once("connect", () => finish(true))
    sock.once("error", () => finish(false))
  })
}
