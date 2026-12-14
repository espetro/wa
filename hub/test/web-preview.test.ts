import assert from "node:assert/strict"
import { test } from "node:test"
import { guardLine, originAllowed, READ_METHODS } from "../web-preview/guard.ts"
import { installProcessShim } from "../web-preview/process-shim.ts"

test("guard forwards read methods with the server-side token", () => {
  for (const method of READ_METHODS) {
    const r = guardLine(JSON.stringify({ id: 7, method, params: { a: 1 }, auth: "browser-value" }), "real")
    assert.ok("forward" in r, method)
    const out = JSON.parse(r.forward)
    assert.equal(out.auth, "real")
    assert.equal(out.id, 7)
    assert.ok(r.forward.endsWith("\n"))
  }
})

test("guard blocks every mutation-like or unknown method", () => {
  for (const method of ["send", "draft.approve", "draft.discard", "draft.put", "mark_read", "markRead", "token.create", "token.revoke", "profiles.list", "nope"]) {
    const r = guardLine(JSON.stringify({ id: 3, method, params: {}, auth: "x" }), "real")
    assert.ok("reply" in r, method)
    const out = JSON.parse(r.reply)
    assert.equal(out.id, 3)
    assert.equal(out.error.code, "denied")
    assert.match(out.error.message, /read-only/)
    assert.ok(!r.reply.includes("real"))
  }
})

test("guard rejects malformed input", () => {
  for (const line of ["not json", "[]", "null", JSON.stringify({ id: 1 })]) {
    assert.ok("reply" in guardLine(line, "real"), line)
  }
})

test("origin check only accepts the preview's own origin", () => {
  assert.ok(originAllowed("http://127.0.0.1:5273", 5273))
  assert.ok(originAllowed("http://localhost:5273", 5273))
  assert.ok(!originAllowed("http://evil.example", 5273))
  assert.ok(!originAllowed("http://127.0.0.1:9999", 5273))
  assert.ok(!originAllowed(undefined, 5273))
})

test("process shim carries output out and keys in", () => {
  const saved = (globalThis as { process: unknown }).process
  try {
    const out: unknown[] = []
    const shim = installProcessShim((m) => out.push(m))
    const p = (globalThis as unknown as { process: any }).process
    shim.resize(120, 40)
    assert.equal(p.stdout.columns, 120)
    p.stdout.write("hi")
    assert.deepEqual(out[0], { type: "write", data: "hi" })
    const keys: string[] = []
    p.stdin.on("data", (b: Uint8Array) => keys.push(new TextDecoder().decode(b)))
    shim.handle({ type: "data", data: "q" })
    assert.deepEqual(keys, ["q"])
    p.exit(0)
    assert.deepEqual(out[1], { type: "exit", code: 0 })
  } finally {
    Object.defineProperty(globalThis, "process", { value: saved, configurable: true, writable: true })
  }
})

test("vite plugin bridge refuses upgrades from foreign or missing origins", async () => {
  const { createServer } = await import("node:http")
  const { default: WebSocket } = await import("ws")
  const { attachHubBridge } = await import("../web-preview/vite-plugin-hub.ts")
  const server = createServer()
  const wss = attachHubBridge(server, () => (server.address() as { port: number }).port)
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as { port: number }).port
  const attempt = (origin?: string) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/hub`, origin ? { origin } : {})
      ws.on("error", () => resolve("rejected"))
      ws.on("open", () => {
        ws.close()
        resolve("open")
      })
    })
  try {
    assert.equal(await attempt("http://evil.example"), "rejected")
    assert.equal(await attempt(undefined), "rejected")
  } finally {
    wss.close()
    server.closeAllConnections()
    server.close()
  }
})
