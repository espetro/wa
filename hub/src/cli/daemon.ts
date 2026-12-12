// `wa daemon run|start|stop|status` and ensureHub(): auto-start the hub when its socket is down.

import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { socketPath, stateDir } from "./paths.ts"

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
      const daemon = await main({ network: async () => new WaSidecar() })
      process.stdout.write(`wa hub listening on ${daemon.socketPath}\n`)
      const shutdown = () => {
        void daemon.close().then(() => process.exit(0))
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
        process.stdout.write("hub not running\n")
        return 0
      }
      process.kill(pid, "SIGTERM")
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
