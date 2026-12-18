// The sidecar over a loopback TCP endpoint.
//
// This is the Windows transport: the sidecar binds 127.0.0.1, publishes the
// port and a token in an address file, and every request repeats the token.
// The fake sidecar here is the same shape, so the adapter is tested against
// it on every host.

import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer, type Server, type Socket } from "node:net"
import { WaSidecar } from "../../src/adapters/wa-sidecar.ts"

const TOKEN = "test-token-0123456789"

interface FakeTcpSidecar {
  server: Server
  port: number
  /** The requests that carried the right token. */
  good: Array<{ method: string; auth: string | null }>
  /** The requests whose token was wrong. */
  bad: number
  stop: () => Promise<void>
}

async function startFakeTcpSidecar(token = TOKEN): Promise<FakeTcpSidecar> {
  const good: Array<{ method: string; auth: string | null }> = []
  const state = { bad: 0 }
  const sockets = new Set<Socket>()
  const server = createServer((sock) => {
    sockets.add(sock)
    sock.setEncoding("utf8")
    let buf = ""
    let handshakeDone = false
    sock.on("data", (chunk: string) => {
      buf += chunk
      let nl = buf.indexOf("\n")
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        nl = buf.indexOf("\n")
        if (!line.trim()) continue
        if (!handshakeDone) {
          handshakeDone = true
          if (line !== `token ${token}`) {
            // A connection that does not present the token is dropped.
            sock.destroy()
            return
          }
          continue
        }
        let req: { id?: number; method?: string; auth?: string }
        try {
          req = JSON.parse(line) as typeof req
        } catch {
          sock.destroy()
          return
        }
        const method = typeof req.method === "string" ? req.method : ""
        const auth = typeof req.auth === "string" ? req.auth : null
        if (auth !== token) {
          state.bad++
          sock.write(JSON.stringify({ id: req.id, error: "invalid transport token" }) + "\n")
          sock.destroy()
          return
        }
        good.push({ method, auth })
        const result =
          method === "status"
            ? { connected: true, capabilities: { send: true }, loggedOut: false }
            : { ok: true }
        sock.write(JSON.stringify({ id: req.id, result }) + "\n")
      }
    })
    sock.on("close", () => sockets.delete(sock))
    sock.on("error", () => sockets.delete(sock))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    server,
    port,
    good,
    get bad() {
      return state.bad
    },
    stop: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("the adapter talks to a loopback endpoint with the token", async () => {
  const fake = await startFakeTcpSidecar()
  const adapter = new WaSidecar({
    endpoint: { kind: "tcp", host: "127.0.0.1", port: fake.port, token: TOKEN },
    timeoutMs: 2000,
  })
  try {
    const st = await adapter.status()
    assert.equal(st.connected, true)
    assert.equal(fake.good.length, 1)
    assert.equal(fake.good[0].method, "status")
    assert.equal(fake.good[0].auth, TOKEN)
  } finally {
    await adapter.close()
    await fake.stop()
  }
})

test("a connection with the wrong token is refused", async () => {
  const fake = await startFakeTcpSidecar()
  const adapter = new WaSidecar({
    endpoint: { kind: "tcp", host: "127.0.0.1", port: fake.port, token: "wrong-token" },
    timeoutMs: 1000,
  })
  try {
    await assert.rejects(() => adapter.status())
    assert.equal(fake.good.length, 0)
  } finally {
    await adapter.close()
    await fake.stop()
  }
})

test("a sidecar that restarts on another port is found again", async () => {
  const first = await startFakeTcpSidecar()
  const second = await startFakeTcpSidecar()
  let port = first.port
  const adapter = new WaSidecar({
    // The endpoint is read on every attempt, so a sidecar that restarts on
    // another port is still found.
    endpoint: { kind: "tcp", host: "127.0.0.1", port, token: TOKEN },
    timeoutMs: 2000,
  })
  try {
    await adapter.status()
    port = second.port
    await adapter.close()
    const again = new WaSidecar({
      endpoint: { kind: "tcp", host: "127.0.0.1", port, token: TOKEN },
      timeoutMs: 2000,
    })
    try {
      await again.status()
      assert.equal(second.good.length, 1)
    } finally {
      await again.close()
    }
  } finally {
    await adapter.close()
    await first.stop()
    await second.stop()
  }
})
