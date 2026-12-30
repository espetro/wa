import { spawn, execFileSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
export const FIXTURES = join(ROOT, "scripts", "release-diagnostics")
export const OUT = resolve(process.env.WA_RELEASE_EVIDENCE ?? join(ROOT, ".release-evidence"))
export const BINARY = resolve(process.env.WA_RELEASE_BINARY ?? join(ROOT, "dist", "wa-observability"))
export const SCRIPTC = process.env.SCRIPTC ?? (existsSync("/Users/josocjoq/.local/share/mise/installs/github-vercel-labs-scriptc/0.6.0/bin/scriptc") ? "/Users/josocjoq/.local/share/mise/installs/github-vercel-labs-scriptc/0.6.0/bin/scriptc" : "scriptc")
export const FLOCK = process.env.FLOCK ?? (existsSync("/opt/homebrew/bin/flock") ? "/opt/homebrew/bin/flock" : "flock")
export const COMPILE_TIMEOUT_MS = Number(process.env.WA_RELEASE_COMPILE_TIMEOUT_MS ?? 600000)

mkdirSync(OUT, { recursive: true })

export function writeJson(name, value) {
  const path = join(OUT, name)
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n")
  return path
}

export function writeText(name, value) {
  const path = join(OUT, name)
  writeFileSync(path, value)
  return path
}

export function isolatedEnv(root, extra = {}) {
  for (const part of ["home", "state", "run", "config", "cache", "tmp"]) mkdirSync(join(root, part), { recursive: true })
  return {
    ...process.env,
    HOME: join(root, "home"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_RUNTIME_DIR: join(root, "run"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    TMPDIR: join(root, "tmp"),
    WA_HUB_ADDR: join(root, "run", "hub.addr"),
    WA_SIDECAR_ADDR: join(root, "run", "sidecar.addr"),
    WA_SESSION_DB: join(root, "state", "session.db"),
    WA_TOKEN: "release-diagnostics-token",
    WA_SIDECAR_BIN: "",
    WA_SIDECAR_ALLOW_SEND: "0",
    WA_SIDECAR_DEBUG: "0",
    WA_AUTOSTART: "0",
    WA_LANG: "en",
    NO_COLOR: "1",
    ...extra,
  }
}

export function tempDir(prefix) {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix))
}

function makeWritable(path) {
  let stat
  try { stat = lstatSync(path) } catch { return }
  if (stat.isSymbolicLink()) return
  try { chmodSync(path, stat.isDirectory() ? 0o700 : 0o600) } catch {}
  if (stat.isDirectory()) {
    let entries = []
    try { entries = readdirSync(path, { withFileTypes: true }) } catch {}
    for (const entry of entries) makeWritable(join(path, entry.name))
  }
}

export function removeTree(path) {
  makeWritable(path)
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

export function execute(command, args, options = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let combined = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill("SIGTERM") } catch {}
      setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 1000).unref()
    }, options.timeoutMs ?? 30000)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout += chunk; combined += chunk; options.onStdout?.(chunk) })
    child.stderr.on("data", (chunk) => { stderr += chunk; combined += chunk; options.onStderr?.(chunk) })
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("close", (code, signal) => {
      clearTimeout(timer)
      const result = { command, args, pid: child.pid, code, signal, stdout, stderr, combined, timedOut }
      if (options.allowFailure || (code === 0 && !timedOut)) resolveResult(result)
      else reject(Object.assign(new Error(`${command} exited code=${code} signal=${signal} timedOut=${timedOut}\n${combined}`), { result }))
    })
    if (options.input !== undefined) child.stdin.end(options.input)
    else if (options.keepStdin !== true) child.stdin.end()
  })
}

export function processSnapshot(rootPid) {
  let rows
  try {
    rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n")
  } catch {
    return []
  }
  const all = new Map()
  for (const line of rows) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match) all.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] })
  }
  const out = []
  const queue = [rootPid]
  const seen = new Set(queue)
  while (queue.length) {
    const parent = queue.shift()
    for (const row of all.values()) {
      if (row.ppid === parent && !seen.has(row.pid)) {
        seen.add(row.pid)
        out.push(row)
        queue.push(row.pid)
      }
    }
  }
  return out
}

export function fileTree(root, base = root) {
  if (!existsSync(root)) return []
  const stat = statSync(root)
  if (!stat.isDirectory()) return [{ path: relative(base, root) || ".", type: "file" }]
  const out = []
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name)
    const item = statSync(path)
    const rel = relative(base, path)
    out.push({ path: rel, type: item.isDirectory() ? "directory" : item.isSocket() ? "socket" : "file" })
    if (item.isDirectory()) out.push(...fileTree(path, base))
  }
  return out
}

export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
