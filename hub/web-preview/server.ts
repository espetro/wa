// Local preview server: `node web-preview/server.ts` (or `pnpm preview`).
// Serves the browser build of the wa TUI and a WebSocket bridge to the hub unix socket.
// Binds 127.0.0.1 only. The bridge is read-only (see guard.ts) and injects the hub token
// server-side. It never starts the hub; if the hub is absent the TUI shows its disconnected state.

import { createServer as createHttpServer } from "node:http"
import { connect } from "node:net"
import { fileURLToPath } from "node:url"
import { createServer as createViteServer } from "vite"
import { WebSocketServer, type WebSocket } from "ws"
import { readToken } from "../src/cli/hubclient.ts"
import { socketPath } from "../src/cli/paths.ts"
import { guardLine, originAllowed } from "./guard.ts"

const HOST = "127.0.0.1"
const port = Number(process.env.WA_PREVIEW_PORT ?? 5273)
const root = fileURLToPath(new URL(".", import.meta.url))

function bridge(ws: WebSocket): void {
  let token: string
  try {
    token = readToken()
  } catch {
    ws.close(1011, "no hub token")
    return
  }
  const hub = connect({ path: socketPath() })
  hub.setEncoding("utf8")
  hub.on("data", (chunk: string) => {
    if (ws.readyState === ws.OPEN) ws.send(chunk)
  })
  hub.on("error", () => ws.close(1011, "hub unreachable"))
  hub.on("close", () => ws.close(1011, "hub closed"))
  let buf = ""
  ws.on("message", (data) => {
    buf += data.toString()
    let nl = buf.indexOf("\n")
    while (nl >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (line.trim()) {
        const result = guardLine(line, token)
        if ("forward" in result) hub.write(result.forward)
        else ws.send(result.reply)
      }
      nl = buf.indexOf("\n")
    }
  })
  ws.on("close", () => hub.destroy())
  ws.on("error", () => hub.destroy())
}

const http = createHttpServer()
const vite = await createViteServer({
  root,
  configFile: fileURLToPath(new URL("./vite.config.ts", import.meta.url)),
  server: { middlewareMode: { server: http }, hmr: false, host: HOST },
  appType: "spa",
  logLevel: "warn",
})
http.on("request", (req, res) => vite.middlewares(req, res))

const wss = new WebSocketServer({ noServer: true })
http.on("upgrade", (req, socket, head) => {
  if (req.url !== "/hub" || !originAllowed(req.headers.origin, port)) {
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, bridge)
})

http.listen(port, HOST, () => {
  console.log(`wa TUI web preview (read-only): http://${HOST}:${port}/`)
  console.log("Ctrl-C to stop. This never starts or touches the hub; it only reads through the existing socket.")
})
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void vite.close().finally(() => process.exit(0))
  })
}
