// Transport: the daemon's only I/O edge. Unix socket NDJSON today; a named
// pipe or loopback transport can implement the same interface later.

import { mkdirSync, rmSync } from "node:fs"
import { chmodSecure } from "../platform.ts"
import { dirname } from "node:path"
import { createServer } from "node:net"
import type { Server, Socket } from "node:net"

export interface Conn {
  /** Write one NDJSON line (the transport appends the newline). */
  send(data: string): void
  onLine(cb: (line: string) => void): void
  onClose(cb: () => void): void
  close(): void
}

export interface Transport {
  listen(path: string): Promise<void>
  onConnection(cb: (conn: Conn) => void): void
  close(): Promise<void>
}

class SocketConn implements Conn {
  private socket: Socket
  private buf = ""
  private lineCbs: Array<(line: string) => void> = []
  private closeCbs: Array<() => void> = []
  private closedFlag = false

  constructor(socket: Socket) {
    this.socket = socket
    socket.on("data", (chunk: Buffer | string) => {
      this.buf += chunk.toString("utf8")
      for (;;) {
        const idx = this.buf.indexOf("\n")
        if (idx < 0) break
        const line = this.buf.slice(0, idx).replace(/\r$/, "")
        this.buf = this.buf.slice(idx + 1)
        if (line.length > 0) {
          for (const cb of this.lineCbs) cb(line)
        }
      }
    })
    const onEnd = () => {
      if (this.closedFlag) return
      this.closedFlag = true
      for (const cb of this.closeCbs) cb()
    }
    socket.on("close", onEnd)
    socket.on("error", () => {})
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

export class UnixSocketTransport implements Transport {
  private server: Server | null = null
  private conns = new Set<SocketConn>()
  private cbs: Array<(conn: Conn) => void> = []

  onConnection(cb: (conn: Conn) => void): void {
    this.cbs.push(cb)
  }

  listen(sockPath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 })
      try {
        chmodSecure(dirname(sockPath), 0o700)
      } catch {
        // best effort
      }
      try {
        rmSync(sockPath, { force: true })
      } catch {
        // best effort
      }
      const server = createServer((socket: Socket) => {
        const conn = new SocketConn(socket)
        this.conns.add(conn)
        socket.on("close", () => this.conns.delete(conn))
        for (const cb of this.cbs) cb(conn)
      })
      server.once("error", reject)
      server.listen(sockPath, () => {
        try {
          chmodSecure(sockPath, 0o600)
        } catch {
          // best effort
        }
        this.server = server
        resolve()
      })
    })
  }

  async close(): Promise<void> {
    for (const c of this.conns) c.close()
    this.conns.clear()
    const s = this.server
    this.server = null
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
  }
}
