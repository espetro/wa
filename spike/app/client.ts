import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect, type Socket } from "node:net"

/** Mirror of src/wa/client.py socket_path(): $XDG_RUNTIME_DIR, else $TMPDIR/whatsapp-tui-<uid>. */
export function socketPath(): string {
  const runtime = process.env.XDG_RUNTIME_DIR
  const dir = runtime || join(tmpdir(), `whatsapp-tui-${typeof process.getuid === "function" ? process.getuid() : 0}`)
  return join(dir, "whatsapp-tui-api.sock")
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** Newline-delimited JSON client for the whatsapp-tui API socket. Read-only by convention. */
export class WaClient {
  private sock: Socket | null = null
  private buf = ""
  private nextId = 0
  private pending = new Map<number, Pending>()
  private connecting: Promise<Socket> | null = null

  private path: string
  private timeoutMs: number

  constructor(path: string = socketPath(), timeoutMs = 15000) {
    this.path = path
    this.timeoutMs = timeoutMs
  }

  private connect(): Promise<Socket> {
    if (this.sock) {
      return Promise.resolve(this.sock)
    }
    if (this.connecting) {
      return this.connecting
    }
    this.connecting = new Promise<Socket>((resolve, reject) => {
      const sock = connect({ path: this.path })
      sock.setEncoding("utf8")
      const fail = (error: Error) => {
        this.connecting = null
        reject(error)
      }
      sock.once("error", fail)
      sock.once("connect", () => {
        sock.off("error", fail)
        this.sock = sock
        this.connecting = null
        sock.on("data", (chunk: string) => this.onData(chunk))
        sock.on("error", (error) => this.onClose(error))
        sock.on("close", () => this.onClose(new Error("whatsapp-tui closed the connection")))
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
    let msg: { id?: number; result?: unknown; error?: unknown }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (typeof msg.id !== "number") {
      return // stray event; the read path skips non-matching ids anyway
    }
    const p = this.pending.get(msg.id)
    if (!p) {
      return
    }
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error !== undefined) {
      p.reject(new Error(String(msg.error)))
    } else {
      p.resolve(msg.result)
    }
  }

  private onClose(error: Error) {
    const sock = this.sock
    this.sock = null
    this.buf = ""
    for (const [id, p] of this.pending) {
      this.pending.delete(id)
      clearTimeout(p.timer)
      p.reject(error)
    }
    sock?.destroy()
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.connect().then(
      () =>
        new Promise<unknown>((resolve, reject) => {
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
    this.onClose(new Error("client closed"))
  }
}
