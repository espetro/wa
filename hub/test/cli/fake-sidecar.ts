// A fake wa sidecar for restart tests: a real executable script that serves the
// minimal TCP endpoint protocol (health/status) on a published endpoint and can
// be started and stopped as a process. Nothing here touches a real sidecar,
// session or chat.
//
// The protocol: the sidecar binds 127.0.0.1 on a free port and publishes
// host, port, token in an endpoint file. Every connection presents the token
// as its first line, then speaks NDJSON. The token is repeated in each
// request's `auth` field.

import { chmodSync, writeFileSync } from "node:fs"

export type FakeVariant =
  | "ready" // health: ready
  | "slow" // health: connecting for ~600ms, then ready
  | "stuck" // health: connecting forever
  | "error" // health: permanent error
  | "legacy" // no health method; status connected=true (an old sidecar)
  | "stubborn" // ready, but ignores SIGTERM

/** The transport token the fake sidecar publishes in its endpoint file. */
export const FAKE_TRANSPORT_TOKEN = "fake-sidecar-transport-token"

/** Write an executable fake sidecar at `path`. Different variants give different file content. */
export function writeFakeSidecar(path: string, variant: FakeVariant): void {
  const token = FAKE_TRANSPORT_TOKEN
  const src = `#!${process.execPath}
// fake sidecar variant=${variant}
const net = require("node:net")
const fs = require("node:fs")
const variant = ${JSON.stringify(variant)}
const token = ${JSON.stringify(token)}
const argv = process.argv.slice(2)
const addrIdx = argv.indexOf("--addr-file")
const addrFile = (addrIdx >= 0 ? argv[addrIdx + 1] : undefined) || process.env.WA_SIDECAR_ADDR
const sessionIdx = argv.indexOf("--session-db")
const sessionDb = (sessionIdx >= 0 ? argv[sessionIdx + 1] : undefined) || process.env.WA_SESSION_DB
const t0 = Date.now()
const now = () => Math.floor(Date.now() / 1000)
function health() {
  let state = "ready"
  if (variant === "stuck" || (variant === "slow" && Date.now() - t0 < 600)) state = "connecting"
  if (variant === "error") state = "error"
  const h = { state, connected: state === "ready", logged_in: true, since: now(), now: now(),
    reconnect: { active: false, attempt: 0 }, sync: { offline_pending: 0, offline_done: true, history_chunks: 0 }, warnings: [] }
  if (state === "error") h.last_error = { message: "fake permanent failure", code: "boom", at: now(), permanent: true }
  return { health: h, send_allowed: false }
}
const server = net.createServer((c) => {
  let buf = ""
  let handshakeDone = false
  c.on("data", (d) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      if (!handshakeDone) {
        handshakeDone = true
        if (line.trim() !== \`token \${token}\`) {
          c.write("denied\\n")
          c.destroy()
          return
        }
        c.write("ok\\n")
        continue
      }
      const req = JSON.parse(line)
      let out
      if (req.method === "health") out = variant === "legacy" ? { id: req.id, error: "unknown method \\"health\\"" } : { id: req.id, result: health() }
      else if (req.method === "status") out = { id: req.id, result: { connected: variant !== "stuck" && variant !== "error", send_allowed: false, paired: variant !== "error" } }
      else out = { id: req.id, error: "unknown method" }
      c.write(JSON.stringify(out) + "\\n")
    }
  })
  c.on("error", () => {})
})
server.listen(0, "127.0.0.1", () => {
  const address = server.address()
  const port = address.port
  const content = \`host=127.0.0.1\\nport=\${port}\\ntoken=\${token}\\n\`
  try { fs.writeFileSync(addrFile, content, { mode: 0o600 }) } catch {}
  console.log("fake sidecar " + variant + " pid " + process.pid + " listening on " + addrFile)
})
process.on("SIGTERM", () => {
  if (variant === "stubborn") return
  try { fs.unlinkSync(addrFile) } catch {}
  process.exit(0)
})
setInterval(() => {}, 1 << 30)
`
  writeFileSync(path, src)
  chmodSync(path, 0o755)
}