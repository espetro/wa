// E2E bridge: serves the built wterm page and runs the real `wa` binary in a
// PTY behind two websocket endpoints.
//
//   node e2e/bridge.ts [--wa ../dist/wa] [--port 5399] [--cols 120] [--rows 36]
//
// /pty  — raw bytes both ways (PTY output in, keystrokes out), spawned per
//         connection with a fully isolated HOME/XDG/WA_* environment.
// /ctl  — JSON control messages: {"type":"resize","cols":n,"rows":n}.
//
// The spawned wa never sees the owner's state: every WA_* and XDG/HOME path
// points into a fresh mkdtemp dir, per the repo's isolation rule.

import { createServer } from "node:http"
import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, extname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { WebSocketServer, WebSocket } from "ws"
import { SidecarPtyBackend } from "pty-ts/sidecar"
import type { PtyProcess } from "pty-ts"
import { SandboxSidecar } from "./sandbox.ts"

const here = fileURLToPath(new URL(".", import.meta.url))
const distDir = join(here, "dist")
const SEED_FIXTURE = join(here, "fixtures", "seed.json")
// One sandbox per bridge run: every `persona=seeded` session attaches its
// daemon to the same emulator, and `sandbox.reset` gives each test a clean
// fixture. The journal under sandboxDir makes mutations durable across the
// daemon restarts each page performs.
const sandboxDir = mkdtempSync(join(tmpdir(), "wa-e2e-sandbox-"))
const sandboxPath = join(sandboxDir, "sidecar.addr")
let sandbox: SandboxSidecar | null = null

async function ensureSandbox(): Promise<SandboxSidecar> {
  if (sandbox === null) {
    sandbox = new SandboxSidecar({ path: sandboxPath, fixture: SEED_FIXTURE })
    await sandbox.start()
  }
  return sandbox
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const PORT = Number(arg("port") ?? process.env.E2E_PORT ?? 5399)
const WA_BIN = resolve(arg("wa") ?? join(here, "..", "..", "dist", "wa"))
const DEFAULT_COLS = Number(arg("cols") ?? 120)
const DEFAULT_ROWS = Number(arg("rows") ?? 36)

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json",
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  // index.html is authored, not bundled: vite lib mode only emits app.js + assets.
  const file = url.pathname === "/" || url.pathname === "/index.html"
    ? join(here, "index.html")
    : join(distDir, url.pathname)
  const allowed = file === join(here, "index.html") || file.startsWith(distDir + "/")
  if (!allowed || !existsSync(file)) {
    res.writeHead(404).end("not found")
    return
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" })
  res.end(readFileSync(file))
})

const backend = new SidecarPtyBackend()
const procs = new Map<WebSocket, { proc: PtyProcess; env: Record<string, string>; root: string }>()

function runWa(args: string[], env: Record<string, string>, cwd: string, timeoutMs = 20000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile(WA_BIN, args, { env, cwd, timeout: timeoutMs }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`wa ${args.join(" ")}: ${stderr || err.message}`))
      else resolvePromise()
    })
  })
}

/** `wa daemon start` returns before hub.addr is published; wait for the file. */
async function waitForFile(path: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`timed out waiting for ${path}`)
}

const ptyWss = new WebSocketServer({ noServer: true })
const ctlWss = new WebSocketServer({ noServer: true })

ptyWss.on("connection", (ws, req) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  const cols = Number(url.searchParams.get("cols") ?? DEFAULT_COLS)
  const rows = Number(url.searchParams.get("rows") ?? DEFAULT_ROWS)
  const persona = url.searchParams.get("persona") ?? "live"

  const root = mkdtempSync(join(tmpdir(), "wa-e2e-"))
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    USER: process.env.USER ?? "wa-e2e",
    LOGNAME: process.env.USER ?? "wa-e2e",
    SHELL: process.env.SHELL ?? "/bin/zsh",
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_RUNTIME_DIR: join(root, "run"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    WA_SESSION_DB: join(root, "session.db"),
    WA_HUB_ADDR: join(root, "hub.addr"),
    // persona=seeded attaches the daemon to the shared sandbox emulator; the
    // live persona keeps the real embedded sidecar on this session's endpoint.
    WA_SIDECAR_ADDR: persona === "seeded" ? sandboxPath : join(root, "sidecar.addr"),
    // The seeded device is a linked, send-capable profile; the live persona
    // keeps the safe default so unpaired surfaces stay read-only.
    WA_MODE: persona === "seeded" ? "rw" : "r",
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    COLORTERM: "truecolor",
  }

  const start = async () => {
    if (persona === "seeded") await ensureSandbox()
    // The TUI only connects to the hub; the daemon (and its sidecar) must
    // already be up. `wa daemon start` daemonizes into this isolated env.
    await runWa(["daemon", "start"], env, root)
    await waitForFile(join(root, "hub.addr"))
    const proc = await backend.spawn({ shell: WA_BIN, args: ["tui"], cwd: root, cols, rows, env })
    procs.set(ws, { proc, env, root })
    proc.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(data, "utf8"))
    })
    proc.onExit(() => ws.close())
  }
  start().catch((err) => {
    console.error("spawn failed:", err)
    ws.close()
  })

  ws.on("message", (data) => {
    const entry = procs.get(ws)
    if (!entry) return
    // Keystrokes arrive as text frames; X10 mouse reports as binary.
    if (typeof data === "string") entry.proc.write(data)
    else if (Buffer.isBuffer(data)) entry.proc.write(new Uint8Array(data))
    else for (const chunk of data) entry.proc.write(new Uint8Array(chunk))
  })
  ws.on("close", () => {
    const entry = procs.get(ws)
    if (entry) {
      entry.proc.kill()
      // The daemon outlives the PTY; stop it in the same isolated env.
      runWa(["daemon", "stop"], entry.env, entry.root).catch(() => {})
    }
    procs.delete(ws)
  })
})

ctlWss.on("connection", (ws) => {
  ws.on("message", (data) => {
    try {
      const msg: unknown = JSON.parse(String(data))
      const m = msg as { type?: string; cols?: number; rows?: number }
      if (m?.type === "resize" && Number.isInteger(m.cols) && Number.isInteger(m.rows)) {
        for (const entry of procs.values()) entry.proc.resize(m.cols as number, m.rows as number)
      }
    } catch {
      /* ignore malformed control frames */
    }
  })
})

const sandboxWss = new WebSocketServer({ noServer: true })

sandboxWss.on("connection", (ws) => {
  ws.on("message", (data) => {
    void (async () => {
      try {
        const msg = JSON.parse(String(data)) as { id?: unknown; method?: string; params?: Record<string, unknown> }
        const sb = await ensureSandbox()
        const result = sb.call(String(msg.method ?? ""), msg.params ?? {})
        ws.send(JSON.stringify({ id: msg.id ?? null, result }))
      } catch (e) {
        ws.send(JSON.stringify({ id: null, error: e instanceof Error ? e.message : String(e) }))
      }
    })()
  })
})

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  if (url.pathname === "/pty") ptyWss.handleUpgrade(req, socket, head, (ws) => ptyWss.emit("connection", ws, req))
  else if (url.pathname === "/ctl") ctlWss.handleUpgrade(req, socket, head, (ws) => ctlWss.emit("connection", ws, req))
  else if (url.pathname === "/sandbox") sandboxWss.handleUpgrade(req, socket, head, (ws) => sandboxWss.emit("connection", ws, req))
  else socket.destroy()
})

server.listen(PORT, "127.0.0.1", () => {
  console.log(`e2e bridge on http://127.0.0.1:${PORT} (wa: ${WA_BIN})`)
})
