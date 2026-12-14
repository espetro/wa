// Vite plugin: the read-only hub bridge, embedded in Vite's own dev and preview servers.
// Browsers cannot open unix sockets, so `/hub` upgrades to a WebSocket that is piped to the hub
// socket through guard.ts (method allowlist, origin check, server-side token). It never starts
// the hub; if the hub is absent the TUI shows its disconnected state. Tokens and chat content
// are never logged.

import type { Server } from "node:http"
import { connect } from "node:net"
import type { Plugin } from "vite"
import { WebSocketServer, type WebSocket } from "ws"
import { readToken } from "../src/cli/hubclient.ts"
import { socketPath } from "../src/cli/paths.ts"
import { guardLine, originAllowed } from "./guard.ts"

export const HUB_PATH = "/hub"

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

/** Attach the `/hub` upgrade handler to a node http server. Exported for tests. */
export function attachHubBridge(httpServer: Server, portOf: () => number): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true })
  httpServer.on("upgrade", (req, socket, head) => {
    // Vite's own HMR socket (different path/protocol) is left to Vite.
    if (req.url?.split("?")[0] !== HUB_PATH) return
    if (!originAllowed(req.headers.origin, portOf())) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, bridge)
  })
  return wss
}

export function hubBridge(): Plugin {
  const portOf = (server: { httpServer: Server | null; config: { server: { port?: number } } }) => () => {
    const addr = server.httpServer?.address()
    return typeof addr === "object" && addr ? addr.port : (server.config.server.port ?? 5273)
  }
  return {
    name: "wa-hub-bridge",
    configureServer(server) {
      if (server.httpServer) attachHubBridge(server.httpServer, portOf(server))
    },
    configurePreviewServer(server) {
      if (server.httpServer) attachHubBridge(server.httpServer, portOf(server))
    },
  }
}
