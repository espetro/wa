// `wa daemon run|start|stop|status` and ensureHub(): auto-start the hub when its socket is down.

import { spawn, execFileSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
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

/** argv that re-executes this program with the given wa args (node script or compiled binary). */
function selfArgv(args: string[]): string[] {
  const script = process.argv[1]
  if (script && /\.(ts|js|mjs|cjs)$/.test(script)) return [process.execPath, script, ...args]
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
 * True when the pid still looks like this wa hub daemon.
 *
 * `hub.pid` can outlive the daemon it names: the pid is recycled by the OS,
 * so signalling it blindly would kill an unrelated process. When the command
 * line can be read, it must mention wa's own `daemon run` entry point. When
 * the platform gives us no way to read it, we refuse to signal and treat the
 * pid file as stale.
 */
export function looksLikeWaDaemon(pid: number, cmd: string | null = processCommand(pid)): boolean {
  if (cmd === null) return false
  if (!cmd.includes("daemon")) return false
  return /(^|[\s/])run([\s]|$)/.test(cmd) || cmd.includes("daemon run")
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

export async function runDaemon(args: string[]): Promise<number> {
  const sub = args[0] ?? "status"
  switch (sub) {
    case "run": {
      const { main } = await import("../daemon/main.ts")
      const { WaSidecar } = await import("../adapters/wa-sidecar.ts")
      const { ensureSidecar } = await import("./sidecar.ts")
      const sidecar = await ensureSidecar()
      const daemon = await main({
        socketPath: socketPath(),
        network: async () => new WaSidecar({ path: sidecarSocketPath() }),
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
      const pid = readPid()
      if (pid === null || !alive(pid)) {
        try {
          unlinkSync(pidFile())
        } catch {}
        process.stdout.write("hub not running\n")
        return 0
      }
      if (!looksLikeWaDaemon(pid)) {
        try {
          unlinkSync(pidFile())
        } catch {}
        process.stdout.write(`hub not running (removed stale pid file for unrelated pid ${pid})\n`)
        return 0
      }
      process.kill(pid, "SIGTERM")
      // Wait for the hub to release the socket and stop its sidecar, so no
      // orphan process outlives the command.
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && alive(pid)) {
        await new Promise((r) => setTimeout(r, 50))
      }
      if (alive(pid)) {
        process.stdout.write(`hub did not stop; see ${logFile()}\n`)
        return 1
      }
      try {
        unlinkSync(pidFile())
      } catch {}
      process.stdout.write("hub stopped\n")
      return 0
    }
    case "status": {
      const up = await probe()
      process.stdout.write(`${up ? "running" : "stopped"} socket=${socketPath()} exists=${existsSync(socketPath())}\n`)
      return up ? 0 : 3
    }
    default:
      process.stderr.write("usage: wa daemon run|start|stop|status\n")
      return 1
  }
}
