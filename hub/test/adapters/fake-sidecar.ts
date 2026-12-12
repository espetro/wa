// Fake whatsapp-tui sidecar for tests: a unix socket speaking the NDJSON
// protocol (docs/SIDECAR.md). Handlers are registered per method; a handler
// may be sync, async, or return a never-resolving promise to simulate a hang.
// Throwing (or returning an Error) produces an {"error": "..."} envelope.

import { createServer, type Server, type Socket } from "node:net"
import { rmSync } from "node:fs"
import { join } from "node:path"

export interface FakeRequest {
  conn: number
  id: number
  method: string
  params: Record<string, unknown>
}

export type FakeHandler = (
  params: Record<string, unknown>,
) => unknown | Promise<unknown>

export class FakeSidecar {
  readonly path: string
  readonly requests: FakeRequest[] = []

  private server: Server | null = null
  private sockets = new Set<Socket>()
  private subscribers = new Set<Socket>()
  private handlers = new Map<string, FakeHandler>()
  private connSeq = 0
  private listening: Promise<void> | null = null

  constructor(dir: string, name = "fake-sidecar.sock") {
    this.path = join(dir, name)
  }

  on(method: string, handler: FakeHandler) {
    this.handlers.set(method, handler)
    return this
  }

  /** Requests seen so far for a method (optionally filtered by params). */
  calls(method: string): FakeRequest[] {
    return this.requests.filter((r) => r.method === method)
  }

  start(): Promise<void> {
    if (this.listening) {
      return this.listening
    }
    this.listening = new Promise<void>((resolve, reject) => {
      const server = createServer((sock) => this.serve(sock))
      server.once("error", reject)
      server.listen(this.path, () => resolve())
      this.server = server
    })
    return this.listening
  }

  /** Broadcast one event line to every subscribed connection. */
  emit(event: Record<string, unknown>) {
    const line = JSON.stringify(event) + "\n"
    for (const sock of this.subscribers) {
      sock.write(line)
    }
  }

  /** Destroy every client connection; the listener stays up (daemon restart). */
  drop() {
    for (const sock of this.sockets) {
      sock.destroy()
    }
    this.subscribers.clear()
  }

  async stop() {
    this.drop()
    const server = this.server
    this.server = null
    this.listening = null
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    try {
      rmSync(this.path, { force: true })
    } catch {
      // best effort
    }
  }

  private serve(sock: Socket) {
    const connId = ++this.connSeq
    this.sockets.add(sock)
    sock.setEncoding("utf8")
    let buf = ""
    sock.on("data", (chunk: string) => {
      buf += chunk
      let nl = buf.indexOf("\n")
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.trim()) {
          this.handle(connId, sock, line)
        }
        nl = buf.indexOf("\n")
      }
    })
    sock.on("close", () => {
      this.sockets.delete(sock)
      this.subscribers.delete(sock)
    })
    sock.on("error", () => {
      this.sockets.delete(sock)
      this.subscribers.delete(sock)
    })
  }

  private write(sock: Socket, msg: Record<string, unknown>) {
    sock.write(JSON.stringify(msg) + "\n")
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
    this.requests.push({ conn: connId, id, method, params })
    const handler = this.handlers.get(method)
    try {
      if (method === "subscribe") {
        const out = handler ? await handler(params) : "subscribed"
        if (out instanceof Error) {
          throw out
        }
        this.subscribers.add(sock)
        this.write(sock, { id, result: "subscribed" })
        return
      }
      const out = handler ? await handler(params) : null
      if (out instanceof Error) {
        this.write(sock, { id, error: out.message })
        return
      }
      this.write(sock, { id, result: out ?? null })
    } catch (e) {
      this.write(sock, { id, error: e instanceof Error ? e.message : String(e) })
    }
  }
}
