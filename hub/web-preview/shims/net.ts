// Browser stand-in for the slice of node:net that HubClient uses: connect({path}) returns a
// socket-like object over a WebSocket to the preview server's /hub bridge. The path is ignored;
// the bridge decides which hub socket to reach.

type Listener = (...args: never[]) => void

class BridgeSocket {
  private ws: WebSocket
  private handlers = new Map<string, Listener[]>()
  private done = false

  constructor() {
    const scheme = self.location.protocol === "https:" ? "wss" : "ws"
    this.ws = new WebSocket(`${scheme}://${self.location.host}/hub`)
    this.ws.addEventListener("open", () => this.emit("connect"))
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") this.emit("data", ev.data)
    })
    this.ws.addEventListener("error", () => this.emit("error", new Error("preview bridge unreachable")))
    this.ws.addEventListener("close", () => {
      this.emit("close")
    })
  }

  private emit(event: string, ...args: unknown[]) {
    if (this.done && event !== "close") return
    for (const fn of [...(this.handlers.get(event) ?? [])]) (fn as (...a: unknown[]) => void)(...args)
  }

  setEncoding() {
    return this
  }
  on(event: string, fn: Listener) {
    const list = this.handlers.get(event) ?? []
    list.push(fn)
    this.handlers.set(event, list)
    return this
  }
  once(event: string, fn: Listener) {
    const wrapped = ((...args: never[]) => {
      this.handlers.set(event, (this.handlers.get(event) ?? []).filter((f) => f !== wrapped))
      fn(...args)
    }) as Listener
    return this.on(event, wrapped)
  }
  write(data: string) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(data)
    return true
  }
  destroy() {
    this.done = true
    this.ws.close()
  }
}

export function connect(_options: { path: string }): BridgeSocket {
  return new BridgeSocket()
}
export function createConnection(options: { path: string }): BridgeSocket {
  return connect(options)
}
export function createServer(): never {
  throw new Error("node:net createServer is not available in the browser preview")
}
