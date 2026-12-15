// `wa sidecar status|restart`: a sequenced stop -> install -> start -> verify handoff
// for the whatsapp-tui sidecar. Not an overlap handoff: two sidecars must never share
// the whatsmeow session store, and WhatsApp allows one companion stream. See docs/SIDECAR.md.
//
// Hard rules: never pair, never log out, never touch session state. The only files this
// writes are the sidecar binary (with a backup), a log, a pidfile and a lock in the wa state dir.

import { spawn, execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  chmodSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { WaSidecar, socketPath as sidecarSocketPath } from "../adapters/wa-sidecar.ts"
import type { NetHealth } from "../health.ts"
import { stateDir } from "./paths.ts"

// ---------- types ----------

export interface BinFingerprint {
  path: string
  ino: number
  size: number
  mtimeMs: number
  sha256: string
}

export interface ProcInfo {
  pid: number
  command: string
  /** The sidecar executable path as it appears in the command line. */
  binary: string
}

export interface Verification {
  /** True when the health oracle (or, degraded, status) said the sidecar is up. */
  ok: boolean
  /** The old sidecar has no `health` method: only connected/not-connected was checked. */
  degraded: boolean
  state?: string
  source?: string
  waitedMs: number
  reason?: string
}

export interface RollbackResult {
  attempted: boolean
  ok: boolean
  reason?: string
  restoredFrom?: string
  pid?: number
  verification?: Verification
}

export interface RestartResult {
  ok: boolean
  /** restart: same binary; upgrade: new binary installed; start: nothing was running; refused: guard rail. */
  action: "restart" | "upgrade" | "start" | "refused"
  dryRun: boolean
  steps: string[]
  old?: { pid: number; binary: string; fingerprint: BinFingerprint | null }
  new?: { pid: number; binary: string; fingerprint: BinFingerprint | null }
  installed: boolean
  backup?: string
  stop?: { signal: "SIGTERM" | "SIGKILL"; escalated: boolean; ms: number }
  verification?: Verification
  rollback: RollbackResult
  logFile: string
  error?: string
  hint?: string
}

export interface RestartOptions {
  binary?: string
  force?: boolean
  dryRun?: boolean
  verifyTimeoutMs?: number
  stopTimeoutMs?: number
}

/** Everything that touches the machine, so tests can substitute pieces. The defaults are real. */
export interface SidecarEnv {
  listProcesses: () => Promise<{ pid: number; command: string }[]>
  probeHealth: (socket: string) => Promise<NetHealth>
  socketLive: (socket: string) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  processName: string
  socket: string
  stateDir: string
  /** The binary to start when nothing is running and none was given. */
  defaultBinary: () => Promise<string | null>
  pollMs: number
}

// ---------- environment ----------

function ps(): Promise<{ pid: number; command: string }[]> {
  return new Promise((res, rej) => {
    execFile("ps", ["-axww", "-o", "pid=,command="], { maxBuffer: 16 << 20 }, (err, out) => {
      if (err) return rej(err)
      const rows: { pid: number; command: string }[] = []
      for (const line of out.split("\n")) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line)
        if (m) rows.push({ pid: Number(m[1]), command: m[2]! })
      }
      res(rows)
    })
  })
}

async function probeHealth(socket: string): Promise<NetHealth> {
  const sc = new WaSidecar({ path: socket, timeoutMs: 2_000 })
  try {
    return await sc.health()
  } finally {
    await sc.close().catch(() => {})
  }
}

async function socketLive(socket: string): Promise<boolean> {
  const { connect } = await import("node:net")
  return new Promise((res) => {
    const s = connect({ path: socket })
    const t = setTimeout(() => {
      s.destroy()
      res(false)
    }, 500)
    s.once("connect", () => {
      clearTimeout(t)
      s.destroy()
      res(true)
    })
    s.once("error", () => {
      clearTimeout(t)
      res(false)
    })
  })
}

function which(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue
    const p = join(dir, name)
    try {
      accessSync(p, constants.X_OK)
      if (statSync(p).isFile()) return p
    } catch {}
  }
  return null
}

export function defaultSidecarEnv(): SidecarEnv {
  const processName = process.env.WA_SIDECAR_PROCESS_NAME || "whatsapp-tui"
  return {
    listProcesses: ps,
    probeHealth,
    socketLive,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    processName,
    socket: sidecarSocketPath(),
    stateDir: stateDir(),
    defaultBinary: async () => process.env.WA_SIDECAR_BIN || which(processName),
    pollMs: 500,
  }
}

// ---------- discovery ----------

const INTERPRETERS = /^(node|bash|sh|zsh|python[\d.]*|ruby|perl)$/

/**
 * Is this command line the sidecar server? argv0 (or the script after a known interpreter)
 * must have the sidecar's basename AND `--server` must be present. A `grep whatsapp-tui --server`
 * or an editor with the name in its arguments does not match.
 */
export function matchSidecar(command: string, name: string): string | null {
  const tokens = command.trim().split(/\s+/)
  if (!tokens.includes("--server")) return null
  const argv0 = tokens[0] ?? ""
  if (basename(argv0) === name) return argv0
  if (INTERPRETERS.test(basename(argv0))) {
    const script = tokens.slice(1).find((t) => !t.startsWith("-"))
    if (script && basename(script) === name) return script
  }
  return null
}

export async function discover(env: SidecarEnv): Promise<ProcInfo[]> {
  const out: ProcInfo[] = []
  for (const p of await env.listProcesses()) {
    if (p.pid === process.pid) continue
    const binary = matchSidecar(p.command, env.processName)
    if (binary) out.push({ pid: p.pid, command: p.command, binary })
  }
  return out
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function fingerprint(path: string): BinFingerprint | null {
  try {
    const st = statSync(path)
    if (!st.isFile()) return null
    return {
      path,
      ino: Number(st.ino),
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    }
  } catch {
    return null
  }
}

function pidFile(env: SidecarEnv): string {
  return join(env.stateDir, "sidecar.pid")
}
function logFile(env: SidecarEnv): string {
  return join(env.stateDir, "sidecar.log")
}
function backupDir(env: SidecarEnv): string {
  return join(env.stateDir, "sidecar-backups")
}

// ---------- status ----------

export interface SidecarStatus {
  processes: ProcInfo[]
  socket: string
  socketLive: boolean
  binary: BinFingerprint | null
  health?: { state: string; source: string; connected: boolean }
}

export async function sidecarStatus(env: SidecarEnv = defaultSidecarEnv()): Promise<SidecarStatus> {
  const processes = await discover(env)
  const live = await env.socketLive(env.socket)
  const st: SidecarStatus = {
    processes,
    socket: env.socket,
    socketLive: live,
    binary: processes[0] ? fingerprint(processes[0].binary) : null,
  }
  if (live) {
    try {
      const h = await env.probeHealth(env.socket)
      st.health = { state: h.state, source: h.source, connected: h.connected }
    } catch {}
  }
  return st
}

// ---------- verification ----------

/**
 * Poll the health oracle until the sidecar is usable, permanently failed, or time runs out.
 * A sidecar without `health` is checked through `status` (connected) and marked degraded.
 */
export async function verify(
  env: SidecarEnv,
  opts: { timeoutMs: number; alive: () => boolean },
): Promise<Verification> {
  const start = Date.now()
  let last: Verification = { ok: false, degraded: false, waitedMs: 0, reason: "no response from the sidecar socket" }
  for (;;) {
    const waitedMs = Date.now() - start
    if (!opts.alive()) {
      return { ...last, ok: false, waitedMs, reason: "the sidecar process exited during verification" }
    }
    try {
      const h = await env.probeHealth(env.socket)
      const degraded = h.source === "status-fallback"
      last = { ok: false, degraded, state: h.state, source: h.source, waitedMs }
      if (h.state === "ready" || h.state === "syncing") return { ...last, ok: true }
      if (h.state === "error" || h.state === "logged_out") {
        return { ...last, reason: `sidecar reports ${h.state}${h.lastError ? `: ${h.lastError.message}` : ""}` }
      }
      last.reason = `still ${h.state}`
    } catch (e) {
      last = { ...last, waitedMs, reason: `socket not answering: ${e instanceof Error ? e.message : String(e)}` }
    }
    if (Date.now() - start >= opts.timeoutMs) return { ...last, waitedMs: Date.now() - start, reason: `timeout: ${last.reason}` }
    await env.sleep(env.pollMs)
  }
}

// ---------- process control ----------

async function stillSidecar(env: SidecarEnv, pid: number, command: string): Promise<boolean> {
  // Re-read the process table right before signalling: the pid must still carry the same
  // command line, so a recycled pid is never signalled.
  const row = (await env.listProcesses()).find((p) => p.pid === pid)
  return row !== undefined && row.command === command && matchSidecar(row.command, env.processName) !== null
}

async function stopProcess(
  env: SidecarEnv,
  p: ProcInfo,
  timeoutMs: number,
): Promise<{ ok: boolean; signal: "SIGTERM" | "SIGKILL"; escalated: boolean; ms: number; error?: string }> {
  const t0 = Date.now()
  if (!(await stillSidecar(env, p.pid, p.command))) {
    return { ok: !pidAlive(p.pid), signal: "SIGTERM", escalated: false, ms: 0, error: pidAlive(p.pid) ? `pid ${p.pid} changed identity; not signalling` : undefined }
  }
  try {
    process.kill(p.pid, "SIGTERM")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") return { ok: false, signal: "SIGTERM", escalated: false, ms: 0, error: String(e) }
  }
  while (Date.now() - t0 < timeoutMs) {
    if (!pidAlive(p.pid)) return { ok: true, signal: "SIGTERM", escalated: false, ms: Date.now() - t0 }
    await env.sleep(100)
  }
  if (!(await stillSidecar(env, p.pid, p.command))) {
    return { ok: !pidAlive(p.pid), signal: "SIGTERM", escalated: false, ms: Date.now() - t0 }
  }
  try {
    process.kill(p.pid, "SIGKILL")
  } catch {}
  for (let i = 0; i < 50 && pidAlive(p.pid); i++) await env.sleep(100)
  return { ok: !pidAlive(p.pid), signal: "SIGKILL", escalated: true, ms: Date.now() - t0 }
}

function startProcess(env: SidecarEnv, binary: string): { pid: number | null; child: { exited: boolean } } {
  mkdirSync(env.stateDir, { recursive: true, mode: 0o700 })
  const out = openSync(logFile(env), "a", 0o600)
  const state = { exited: false }
  const child = spawn(binary, ["--server"], { detached: true, stdio: ["ignore", out, out], env: process.env })
  child.once("exit", () => {
    state.exited = true
  })
  child.once("error", () => {
    state.exited = true
  })
  child.unref()
  closeSync(out)
  if (child.pid) writeFileSync(pidFile(env), String(child.pid), { mode: 0o600 })
  return { pid: child.pid ?? null, child: state }
}

function installBinary(src: string, target: string): void {
  // Copy beside the target, then rename: the target gets a fresh inode (a running or
  // signed binary is never overwritten in place, which macOS punishes with SIGKILL).
  const tmp = join(dirname(target), `.${basename(target)}.wa-${randomBytes(4).toString("hex")}`)
  copyFileSync(src, tmp)
  chmodSync(tmp, 0o755)
  renameSync(tmp, target)
}

function takeLock(env: SidecarEnv): () => void {
  mkdirSync(env.stateDir, { recursive: true, mode: 0o700 })
  const p = join(env.stateDir, "sidecar-restart.lock")
  try {
    const held = Number(readFileSync(p, "utf8"))
    if (Number.isInteger(held) && held > 0 && pidAlive(held)) throw new Error(`another wa sidecar restart is running (pid ${held})`)
    unlinkSync(p)
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("another")) throw e
  }
  writeFileSync(p, String(process.pid), { flag: "wx", mode: 0o600 })
  return () => {
    try {
      unlinkSync(p)
    } catch {}
  }
}

function pruneBackups(dir: string, keep = 5): void {
  try {
    const files = readdirSync(dir)
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const x of files.slice(keep)) unlinkSync(join(dir, x.f))
  } catch {}
}

// ---------- restart ----------

export async function restartSidecar(opts: RestartOptions, env: SidecarEnv = defaultSidecarEnv()): Promise<RestartResult> {
  const verifyTimeoutMs = opts.verifyTimeoutMs ?? 60_000
  const stopTimeoutMs = opts.stopTimeoutMs ?? 15_000
  const dryRun = opts.dryRun === true
  const res: RestartResult = {
    ok: false,
    action: "restart",
    dryRun,
    steps: [],
    installed: false,
    rollback: { attempted: false, ok: false },
    logFile: logFile(env),
  }
  const refuse = (error: string, hint?: string): RestartResult => ({ ...res, action: "refused", error, hint })

  const procs = await discover(env)
  const live = await env.socketLive(env.socket)

  // Guard rails.
  if (procs.length > 1 && !opts.force) {
    return refuse(
      `ambiguous: ${procs.length} ${env.processName} --server processes (pids ${procs.map((p) => p.pid).join(", ")}); not guessing which to stop`,
      "Stop the extras yourself, or pass --force to stop all of them and start one.",
    )
  }
  if (procs.length === 0 && live) {
    return refuse(
      `the sidecar socket ${env.socket} answers but no ${env.processName} --server process was found; refusing to start a second sidecar next to something unidentified`,
      "Find the owner of the socket (lsof -U | grep whatsapp-tui-api) and stop it, or set WA_SIDECAR_PROCESS_NAME if the binary has another name.",
    )
  }

  const oldProc = procs[0]
  // Where the sidecar lives, and what to run.
  let target: string | null = oldProc ? oldProc.binary : null
  if (target && !target.includes("/")) target = which(target)
  if (target) target = resolve(target)
  const requested = opts.binary ? resolve(opts.binary) : null
  if (!target) target = requested ?? (await env.defaultBinary())
  if (!target) return refuse(`cannot work out which binary to start: no running sidecar and no --binary`, "Pass --binary <path> or set WA_SIDECAR_BIN.")

  const upgrade = requested !== null && requested !== target && oldProc !== undefined
  const toRun = requested ?? target
  const newFp = fingerprint(toRun)
  if (!newFp) return refuse(`binary ${toRun} does not exist or is not a file`)
  try {
    accessSync(toRun, constants.X_OK)
  } catch {
    return refuse(`binary ${toRun} is not executable`)
  }
  const oldFp = fingerprint(target)
  if (upgrade) {
    try {
      accessSync(dirname(target), constants.W_OK)
    } catch {
      return refuse(`cannot install over ${target}: ${dirname(target)} is not writable`, "Fix permissions, or run without --binary.")
    }
  }

  res.action = oldProc ? (upgrade ? "upgrade" : "restart") : "start"
  if (oldProc) res.old = { pid: oldProc.pid, binary: target, fingerprint: oldFp }

  const backupPath = upgrade ? join(backupDir(env), `${basename(target)}.${new Date().toISOString().replace(/[:.]/g, "-")}`) : undefined
  // The plan. Printed in dry-run and recorded in the result either way.
  for (const p of procs) res.steps.push(`stop pid ${p.pid} (${p.binary}) with SIGTERM, SIGKILL after ${stopTimeoutMs / 1000}s if it will not exit`)
  if (upgrade) {
    res.steps.unshift(`back up ${target} to ${backupPath}`)
    res.steps.push(`install ${requested} over ${target} (copy + atomic rename)`)
  }
  res.steps.push(`start ${upgrade ? target : toRun} --server detached, log ${logFile(env)}`)
  res.steps.push(`verify on ${env.socket}: health until ready/syncing, up to ${verifyTimeoutMs / 1000}s (falls back to status, degraded, for a sidecar without health)`)
  if (upgrade) res.steps.push(`on failure: stop the new process, restore ${backupPath} over ${target}, start and verify it again`)
  else res.steps.push("on failure: report only (same binary, nothing to roll back to)")
  res.steps.push("never touches session.db, pairing or login")

  if (dryRun) {
    res.ok = true
    res.installed = false
    if (backupPath) res.backup = backupPath
    return res
  }

  let unlock: () => void
  try {
    unlock = takeLock(env)
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e))
  }
  try {
    if (backupPath) {
      mkdirSync(backupDir(env), { recursive: true, mode: 0o700 })
      copyFileSync(target, backupPath)
      chmodSync(backupPath, 0o755)
      res.backup = backupPath
      pruneBackups(backupDir(env))
    }

    // 1. stop old
    for (const p of procs) {
      const s = await stopProcess(env, p, stopTimeoutMs)
      res.stop = { signal: s.signal, escalated: s.escalated, ms: s.ms }
      if (!s.ok) {
        res.error = `could not stop pid ${p.pid}${s.error ? `: ${s.error}` : ""}; nothing was started`
        return res
      }
    }

    // 2. install new
    if (upgrade) {
      try {
        installBinary(requested!, target)
        res.installed = true
      } catch (e) {
        res.error = `install failed: ${e instanceof Error ? e.message : String(e)}`
        res.rollback = await rollBack(env, res, target, null, verifyTimeoutMs)
        return res
      }
    }

    // 3. start + verify
    const started = startProcess(env, target)
    res.new = { pid: started.pid ?? 0, binary: target, fingerprint: fingerprint(target) }
    if (started.pid === null) {
      res.error = "spawn failed"
    } else {
      res.verification = await verify(env, {
        timeoutMs: verifyTimeoutMs,
        alive: () => !started.child.exited && pidAlive(started.pid!),
      })
      res.ok = res.verification.ok
      if (!res.ok) res.error = `verification failed: ${res.verification.reason}`
    }
    if (res.ok) return res

    // 4. failure: roll back when there is a different previous binary
    if (upgrade) {
      if (started.pid) await stopProcess(env, { pid: started.pid, command: (await commandOf(env, started.pid)) ?? "", binary: target }, stopTimeoutMs)
      res.rollback = await rollBack(env, res, target, backupPath!, verifyTimeoutMs)
    } else {
      res.hint = "Same binary, so no rollback. Check the log above, then retry or run `wa doctor`."
    }
    return res
  } finally {
    unlock()
  }
}

async function commandOf(env: SidecarEnv, pid: number): Promise<string | null> {
  return (await env.listProcesses()).find((p) => p.pid === pid)?.command ?? null
}

async function rollBack(
  env: SidecarEnv,
  res: RestartResult,
  target: string,
  backup: string | null,
  verifyTimeoutMs: number,
): Promise<RollbackResult> {
  const rb: RollbackResult = { attempted: true, ok: false }
  try {
    if (backup && res.installed) {
      installBinary(backup, target)
      rb.restoredFrom = backup
    } else if (backup && !res.installed) {
      rb.restoredFrom = backup // target never changed
    }
    const started = startProcess(env, target)
    rb.pid = started.pid ?? undefined
    if (started.pid === null) {
      rb.reason = "spawn of the previous binary failed"
      return rb
    }
    rb.verification = await verify(env, {
      timeoutMs: verifyTimeoutMs,
      alive: () => !started.child.exited && pidAlive(started.pid!),
    })
    rb.ok = rb.verification.ok
    if (!rb.ok) rb.reason = rb.verification.reason
  } catch (e) {
    rb.reason = e instanceof Error ? e.message : String(e)
  }
  if (!rb.ok) res.hint = `Rollback did not verify. The previous binary is kept at ${backup ?? target}; inspect ${res.logFile} and run \`wa doctor\`.`
  return rb
}

// ---------- rendering ----------

export function renderRestart(r: RestartResult): string {
  const l: string[] = []
  if (r.dryRun) l.push("dry run: nothing was changed. Plan:")
  else l.push(`${r.ok ? "ok" : r.action === "refused" ? "refused" : "FAILED"}: sidecar ${r.action}`)
  if (r.error) l.push(`error: ${r.error}`)
  if (r.dryRun) r.steps.forEach((s, i) => l.push(`  ${i + 1}. ${s}`))
  if (r.old) l.push(`old: pid ${r.old.pid} ${r.old.binary}${r.old.fingerprint ? ` sha256 ${r.old.fingerprint.sha256.slice(0, 12)}` : ""}`)
  if (r.new) l.push(`new: pid ${r.new.pid} ${r.new.binary}${r.new.fingerprint ? ` sha256 ${r.new.fingerprint.sha256.slice(0, 12)}` : ""}`)
  if (r.stop) l.push(`stop: ${r.stop.signal}${r.stop.escalated ? " (escalated)" : ""} in ${r.stop.ms}ms`)
  if (r.installed) l.push(`installed; previous binary backed up at ${r.backup}`)
  if (r.verification) {
    const v = r.verification
    l.push(`verification: ${v.ok ? "ok" : "failed"}${v.degraded ? " (degraded: sidecar has no health method, only connected/not was checked)" : ""} state=${v.state ?? "?"} after ${v.waitedMs}ms${v.reason ? ` (${v.reason})` : ""}`)
  }
  if (r.rollback.attempted) l.push(`rollback: ${r.rollback.ok ? "ok" : "FAILED"}${r.rollback.reason ? ` (${r.rollback.reason})` : ""}`)
  if (r.hint) l.push(`hint: ${r.hint}`)
  if (!r.dryRun) l.push(`log: ${r.logFile}`)
  return l.join("\n") + "\n"
}

export function renderStatusText(s: SidecarStatus): string {
  const l = [`socket: ${s.socket} (${s.socketLive ? "live" : "not answering"})`]
  if (s.processes.length === 0) l.push("process: none found")
  for (const p of s.processes) l.push(`process: pid ${p.pid} ${p.binary}`)
  if (s.binary) l.push(`binary: sha256 ${s.binary.sha256.slice(0, 12)} size ${s.binary.size}`)
  if (s.health) l.push(`health: ${s.health.state} (source ${s.health.source})`)
  return l.join("\n") + "\n"
}
