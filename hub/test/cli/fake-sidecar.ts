// A fake wa sidecar for restart tests: a real executable script that serves the
// minimal socket protocol (health/status) on its socket and can be started and
// stopped as a process. Nothing here touches a real sidecar, session or chat.

import { chmodSync, writeFileSync } from "node:fs"

export type FakeVariant =
  | "ready" // health: ready
  | "slow" // health: connecting for ~600ms, then ready
  | "stuck" // health: connecting forever
  | "error" // health: permanent error
  | "legacy" // no health method; status connected=true (an old sidecar)
  | "stubborn" // ready, but ignores SIGTERM

/** Write an executable fake sidecar at `path`. Different variants give different file content. */
export function writeFakeSidecar(path: string, variant: FakeVariant): void {
  const src = `#!${process.execPath}
// fake sidecar variant=${variant}
const net = require("node:net")
const fs = require("node:fs")
const variant = ${JSON.stringify(variant)}
const argv = process.argv.slice(2)
const sockIdx = argv.indexOf("--socket")
const sock = (sockIdx >= 0 ? argv[sockIdx + 1] : undefined) || process.env.WA_SIDECAR_SOCKET
const t0 = Date.now()
try { fs.unlinkSync(sock) } catch {}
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
  c.on("data", (d) => {
    buf += d.toString()
    let i
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      const req = JSON.parse(line)
      let out
      if (req.method === "health") out = variant === "legacy" ? { id: req.id, error: "unknown method \\"health\\"" } : { id: req.id, result: health() }
      else if (req.method === "status") out = { id: req.id, result: { connected: variant !== "stuck" && variant !== "error", send_allowed: false } }
      else out = { id: req.id, error: "unknown method" }
      c.write(JSON.stringify(out) + "\\n")
    }
  })
  c.on("error", () => {})
})
server.listen(sock, () => console.log("fake sidecar " + variant + " pid " + process.pid + " listening"))
process.on("SIGTERM", () => {
  if (variant === "stubborn") return
  try { fs.unlinkSync(sock) } catch {}
  process.exit(0)
})
setInterval(() => {}, 1 << 30)
`
  writeFileSync(path, src)
  chmodSync(path, 0o755)
}
