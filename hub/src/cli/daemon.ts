// `wa daemon run|start|stop|status|restart` and ensureHub(): auto-start the hub when its socket is down.

import { spawn, execFileSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { isAbsolute, join, resolve } from "node:path"
import { socketPath, sidecarSocketPath, stateDir } from "./paths.ts"

const pidFile = () => join(stateDir(), "hub.pid")
const logFile = () => join(stateDir(), "hub.log")

/** True when something accepts connections on the hub socket. */
export function probe(path: string = socketPath(), timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ path })
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    const t = setTimeout(() => done(false), timeoutMs)
    s.once("connect", () => {
      clearTimeout(t)
      done(true)
    })
    s.once("error", () => {
      clearTimeout(t)
      done(false)
    })
  })
}

/** The script path when running under Node, or null when running as the compiled binary. */
function runningScript(): string | null {
  const script = process.argv[1]
  return script && /\.(ts|js|mjs|cjs)$/.test(script) ? script : null
}

/** argv that re-executes this program with the given wa args (node script or compiled binary). */
function selfArgv(args: string[]): string[] {
  const script = runningScript()
  if (script !== null) return [process.execPath, script, ...args]
  return [process.execPath, ...args]
}

function readPid(): number | null {
  try {
    const n = Number(readFileSync(pidFile(), "utf8").trim())
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * The command line of a process, or null when it cannot be read.
 * Linux: /proc/<pid>/cmdline. Elsewhere (macOS): `ps -o command=`.
 */
export function processCommand(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8")
    if (raw.length > 0) return raw.split("\0").filter(Boolean).join(" ")
  } catch {
    // not Linux, or the process is gone
  }
  try {
    const out = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const line = out.trim()
    return line.length > 0 ? line : null
  } catch {
    return null
  }
}

/**
 * The canonical executable path of a live process, or null when it cannot be read.
 * Linux: /proc/<pid>/exe. Elsewhere (macOS): the first text mapping from `lsof`.
 */
export function processExecutable(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const exe = realpathSync(`/proc/${pid}/exe`)
    return exe.length > 0 ? exe : null
  } catch {
    // not Linux, or the process is gone
  }
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    for (const line of out.split("\n")) {
      if (line.startsWith("n/")) return canonicalPath(line.slice(1))
    }
  } catch {
    // lsof unavailable or process gone
  }
  return null
}

/** Absolute, existing paths only: relative or unreadable paths have no verifiable identity. */
function canonicalPath(path: string | null | undefined): string | null {
  if (!path || !isAbsolute(path)) return null
  try {
    const resolved = realpathSync(path)
    return resolved.length > 0 ? resolved : null
  } catch {
    return null
  }
}

/** The executable and development entrypoint identities that belong to this wa installation. */
export interface DaemonIdentity {
  /** Canonical path of this compiled wa binary. */
  execPath?: string | null
  /** Canonical path of the allowed Node executable for development runs. */
  nodePath?: string | null
  /** Path of the resolved hub/src/cli/main.ts development entrypoint. */
  mainPath?: string | null
}

function selfIdentity(): Required<DaemonIdentity> {
  const exe = canonicalPath(process.execPath)
  const mainPath = canonicalPath(resolve(import.meta.dirname, "main.ts"))
  if (runningScript() !== null) return { execPath: null, nodePath: exe, mainPath }
  return { execPath: exe, nodePath: null, mainPath }
}

/**
 * Pure argv identity check. `argv` must already hold canonical absolute paths.
 * Accepts only `[wa, "daemon", "run"]` or `[node, main.ts, "daemon", "run"]`.
 */
export function isWaDaemonArgv(argv: readonly string[], identity: DaemonIdentity): boolean {
  const exe = argv[0]
  if (!exe || !isAbsolute(exe)) return false
  if (argv.length === 3) {
    return argv[1] === "daemon" && argv[2] === "run" && !!identity.execPath && exe === identity.execPath
  }
  if (argv.length === 4) {
    const script = argv[1]
    return (
      argv[2] === "daemon" &&
      argv[3] === "run" &&
      !!identity.nodePath &&
      exe === identity.nodePath &&
      !!identity.mainPath &&
      !!script &&
      isAbsolute(script) &&
      script === identity.mainPath
    )
  }
  return false
}

/**
 * True when the pid is still this wa hub daemon.
 *
 * `hub.pid` can outlive the daemon it names: the pid is recycled by the OS,
 * so signalling it blindly would kill an unrelated process. Both the OS-level
 * executable and the exact `daemon run` argv must match this compiled binary,
 * or the allowed Node executable running the resolved `hub/src/cli/main.ts`.
 * When either cannot be read or verified, we refuse to signal and treat the
 * pid file as stale.
 */
export function looksLikeWaDaemon(
  pid: number,
  cmd: string | null = processCommand(pid),
  identity: DaemonIdentity = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || cmd === null) return false
  const trimmed = cmd.trim()
  const suffix = " daemon run"
  if (!trimmed.endsWith(suffix)) return false
  const head = trimmed.slice(0, -suffix.length)
  if (head.length === 0) return false

  const self = selfIdentity()
  const expected: Required<DaemonIdentity> = {
    execPath: identity.execPath !== undefined ? canonicalPath(identity.execPath) : self.execPath,
    nodePath: identity.nodePath !== undefined ? canonicalPath(identity.nodePath) : self.nodePath,
    mainPath: identity.mainPath !== undefined ? canonicalPath(identity.mainPath) : self.mainPath,
  }
  if (expected.execPath !== null) {
    const exe = canonicalPath(head)
    if (exe !== null && exe === expected.execPath) {
      if (alive(pid) && processExecutable(pid) !== expected.execPath) return false
      return isWaDaemonArgv([exe, "daemon", "run"], expected)
    }
  }
  if (expected.nodePath !== null && expected.mainPath !== null) {
    const marker = ` ${expected.mainPath}`
    if (head.endsWith(marker)) {
      const nodeExe = canonicalPath(head.slice(0, -marker.length))
      if (nodeExe !== null && nodeExe === expected.nodePath) {
        if (alive(pid) && processExecutable(pid) !== expected.nodePath) return false
        return isWaDaemonArgv([nodeExe, expected.mainPath, "daemon", "run"], expected)
      }
    }
  }
  return false
}

/** Start the hub detached and wait (up to waitMs) for its socket. */
export async function startDetached(waitMs = 6000): Promise<boolean> {
  if (await probe()) return true
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  const out = openSync(logFile(), "a", 0o600)
  const [cmd, ...rest] = selfArgv(["daemon", "run"])
  const child = spawn(cmd, rest, { detached: true, stdio: ["ignore", out, out] })
  child.unref()
  closeSync(out)
  if (child.pid) writeFileSync(pidFile(), String(child.pid), { mode: 0o600 })
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (await probe()) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

/** Make sure a hub is reachable; start one if not. */
export async function ensureHub(): Promise<boolean> {
  return (await probe()) || (await startDetached())
}

/** What happened when wa tried to stop the daemon it owns. */
export type StopOutcome =
  /** The daemon was signalled and is gone. */
  | { readonly outcome: "stopped"; readonly pid: number }
  /** There was no daemon running. */
  | { readonly outcome: "not-running" }
  /** The pid file named a process that is not wa's daemon, so nothing was signalled. */
  | { readonly outcome: "refused"; readonly pid: number }
  /** The daemon was signalled but did not go away. */
  | { readonly outcome: "still-running"; readonly pid: number }

function removePidFile(): void {
  try {
    unlinkSync(pidFile())
  } catch {
    // nothing to remove
  }
}

/**
 * Stop the daemon wa owns.
 *
 * The ownership evidence is the pid file plus the command line of that pid:
 * a pid wa cannot prove is its own daemon is never signalled, exactly as the
 * stop path has always done. A stale pid file is removed either way.
 */
export async function stopOwnedDaemon(): Promise<StopOutcome> {
  const pid = readPid()
  if (pid === null || !alive(pid)) {
    removePidFile()
    return { outcome: "not-running" }
  }
  if (!looksLikeWaDaemon(pid)) {
    removePidFile()
    return { outcome: "refused", pid }
  }
  process.kill(pid, "SIGTERM")
  // Wait for the hub to release the socket and stop its sidecar, so no
  // orphan process outlives the command.
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && alive(pid)) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (alive(pid)) return { outcome: "still-running", pid }
  removePidFile()
  return { outcome: "stopped", pid }
}

/**
 * Restart the daemon wa owns.
 *
 * The old daemon is stopped with the same ownership evidence the stop path
 * uses, then a new one is started with the same helper the start path uses.
 * Nothing about the session, the token or the profile is touched. When no
 * daemon is running this is a start, not an error. When the pid file names a
 * process wa cannot prove is its own daemon, nothing is signalled, no second
 * daemon is started, and the command that stops it by hand is printed.
 */
export async function restartDaemon(): Promise<number> {
  const stopped = await stopOwnedDaemon()
  if (stopped.outcome === "refused") {
    process.stdout.write(
      `refusing to restart: pid ${stopped.pid} is not this wa daemon (removed the stale pid file); stop it by hand with: ${selfArgv(["daemon", "stop"]).join(" ")}\n`,
    )
    return 1
  }
  if (stopped.outcome === "still-running") {
    process.stdout.write(`hub did not stop; see ${logFile()}\n`)
    return 1
  }
  const oldPid = stopped.outcome === "stopped" ? stopped.pid : null
  if (await probe()) {
    process.stdout.write(
      `a hub is already answering on ${socketPath()} and wa does not own its pid file; not starting a second daemon\n`,
    )
    return 1
  }
  if (!(await startDetached())) {
    process.stdout.write(`hub failed to start; see ${logFile()}\n`)
    return 1
  }
  const newPid = readPid()
  process.stdout.write(`hub restarted old_pid=${oldPid ?? "none"} new_pid=${newPid ?? "unknown"}\n`)
  process.stdout.write(`check it with: wa daemon status\n`)
  return 0
}

export async function runDaemon(args: string[]): Promise<number> {
  const sub = args[0] ?? "status"
  switch (sub) {
    case "run": {
      const { main } = await import("../daemon/main.ts")
      const { WaSidecar } = await import("../adapters/wa-sidecar.ts")
      const { ensureSidecar, sidecarHolder } = await import("./sidecar.ts")
      const sidecar = await ensureSidecar()
      const daemon = await main({
        socketPath: socketPath(),
        network: async () =>
          new WaSidecar({
            path: sidecarSocketPath(),
            // When the sidecar is gone, start one again. A sidecar that is
            // alive but unreachable (its socket file was unlinked) keeps the
            // session database: it restores its own socket, so wa waits for
            // it instead of starting a second one.
            onUnreachable: async () => {
              if (sidecarHolder()) return
              await ensureSidecar()
            },
          }),
      })
      process.stdout.write(`wa hub listening on ${daemon.socketPath}\n`)
      const shutdown = () => {
        void (async () => {
          await daemon.close()
          if (sidecar) await sidecar.stop()
          process.exit(0)
        })()
      }
      process.on("SIGINT", shutdown)
      process.on("SIGTERM", shutdown)
      await new Promise<void>(() => {})
      return 0
    }
    case "start": {
      const ok = await startDetached()
      process.stdout.write(ok ? `hub running (${socketPath()})\n` : `hub failed to start; see ${logFile()}\n`)
      return ok ? 0 : 1
    }
    case "stop": {
      const res = await stopOwnedDaemon()
      if (res.outcome === "not-running") {
        process.stdout.write("hub not running\n")
        return 0
      }
      if (res.outcome === "refused") {
        process.stdout.write(`hub not running (removed stale pid file for unrelated pid ${res.pid})\n`)
        return 0
      }
      if (res.outcome === "still-running") {
        process.stdout.write(`hub did not stop; see ${logFile()}\n`)
        return 1
      }
      process.stdout.write("hub stopped\n")
      return 0
    }
    case "restart": {
      return restartDaemon()
    }
    case "status": {
      const up = await probe()
      process.stdout.write(`${up ? "running" : "stopped"} socket=${socketPath()} exists=${existsSync(socketPath())}\n`)
      return up ? 0 : 3
    }
    default:
      process.stderr.write("usage: wa daemon run|start|stop|status|restart\n")
      return 1
  }
}
