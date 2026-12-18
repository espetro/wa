// `wa sidecar status|start|stop|restart` and sidecar supervision for the hub
// daemon.
//
// The hub only ever talks to a sidecar on wa's own socket
// (`WA_SIDECAR_SOCKET` or `$XDG_RUNTIME_DIR/wa/sidecar.sock`). If a socket is
// already answering, the hub attaches to it and never kills or replaces it.
//
// The sidecar that wa itself spawned is recorded in `sidecar.pid`. That file
// is what makes `wa sidecar restart` possible without ever signalling a
// process wa does not own: a pid that is not a wa sidecar on our socket is
// never touched.

import { connect } from "node:net"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { sidecarSocketPath, stateDir } from "./paths.ts"
import { spawnSidecar, type SidecarHandle } from "../sidecar/supervisor.ts"
import { WaSidecar } from "../adapters/wa-sidecar.ts"
import { processCommand } from "./daemon.ts"

/** The pid file of the sidecar wa spawned. */
export function sidecarPidFile(): string {
  return join(stateDir(), "sidecar.pid")
}

/** The log of the sidecar wa spawned. */
export function sidecarLogFile(): string {
  return join(stateDir(), "sidecar.log")
}

/** A live sidecar that holds the socket. */
export interface SidecarHolder {
  pid: number
  command: string
}

/** True when a sidecar accepts connections on `path`. */
export function probeSidecar(path: string = sidecarSocketPath(), timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ path })
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      s.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    s.once("connect", () => finish(true))
    s.once("error", () => finish(false))
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** True when the pid is alive. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The pid recorded in the sidecar pid file, or null. */
export function readSidecarPid(): number | null {
  try {
    const n = Number(readFileSync(sidecarPidFile(), "utf8").trim())
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

/**
 * True when the process is a wa sidecar serving this socket.
 *
 * The command line has to name the socket path and the serve command: a pid
 * that was recycled by the operating system, or a process of another tool,
 * never matches.
 */
export function looksLikeWaSidecar(
  pid: number,
  socket: string,
  cmd: string | null = processCommand(pid),
): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || cmd === null) return false
  const trimmed = cmd.trim()
  if (!trimmed.includes(socket)) return false
  if (!/(^|\s|\/)wa-sidecar(\.exe)?(\s|$)/.test(trimmed)) return false
  return /(^|\s)serve(\s|$)/.test(trimmed)
}

/**
 * The live sidecar that holds the socket, when wa spawned it.
 *
 * Returns null when no sidecar of ours is alive, when the pid file is stale,
 * or when the process on it is not a wa sidecar on this socket.
 */
export function sidecarHolder(socket: string = sidecarSocketPath()): SidecarHolder | null {
  const pid = readSidecarPid()
  if (pid === null) return null
  if (!processAlive(pid)) return null
  const cmd = processCommand(pid)
  if (!looksLikeWaSidecar(pid, socket, cmd)) return null
  return { pid, command: cmd ?? "" }
}

/**
 * Ensures a sidecar is reachable. If one is already listening, returns null
 * (the caller must not stop it). If one of ours is alive but unreachable
 * (its socket file was unlinked), waits for it to restore the socket instead
 * of starting a second sidecar on the same session database. Otherwise spawns
 * the embedded sidecar and waits up to `waitMs` for its socket.
 */
export async function ensureSidecar(waitMs = 4000): Promise<SidecarHandle | null> {
  if (await probeSidecar()) return null
  const holder = sidecarHolder()
  if (holder) {
    // A sidecar of ours is alive but cannot be reached: it still holds the
    // session database, so a second sidecar must not start next to it.
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      await sleep(100)
      if (await probeSidecar()) return null
      if (!processAlive(holder.pid)) break
    }
    return null
  }
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
  const logFd = openSync(sidecarLogFile(), "a", 0o600)
  let handle: SidecarHandle
  try {
    handle = await spawnSidecar({ logFd })
  } finally {
    closeSync(logFd)
  }
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (handle.child.exitCode !== null) break
    if (await probeSidecar()) return handle
    await sleep(100)
  }
  await handle.stop()
  return null
}

/** The result of a repair attempt. */
export interface SidecarRepair {
  ok: boolean
  message: string
  pid: number | null
}

/**
 * Brings a broken sidecar back without touching the WhatsApp identity.
 *
 * It works when the socket file is gone, when the socket file is stale and
 * when the sidecar is alive but unreachable. It never signals a process that
 * is not a wa sidecar of this installation: that case is reported with the
 * command to stop it by hand.
 *
 * This is the repair `wa doctor --repair` runs. The `wa sidecar restart`
 * command is the sequenced stop -> install -> start -> verify handoff in
 * `sidecar-restart.ts`; it repairs the same failures and can also swap the
 * binary.
 */
export async function repairSidecar(
  opts: { socket?: string; waitMs?: number } = {},
): Promise<SidecarRepair> {
  const sock = opts.socket ?? sidecarSocketPath()
  const holder = sidecarHolder(sock)
  if (holder) {
    try {
      process.kill(holder.pid, "SIGTERM")
    } catch {
      // the process died on its own
    }
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && processAlive(holder.pid)) {
      await sleep(50)
    }
    if (processAlive(holder.pid)) {
      return {
        ok: false,
        pid: holder.pid,
        message: `the sidecar (pid ${holder.pid}) did not stop; stop it by hand (kill ${holder.pid}) and run \`wa sidecar restart\` again`,
      }
    }
  } else {
    const pid = readSidecarPid()
    if (pid !== null && processAlive(pid)) {
      return {
        ok: false,
        pid,
        message: `pid ${pid} holds the sidecar socket but it is not a wa sidecar of this installation; stop it by hand (kill ${pid}) and run \`wa sidecar restart\` again`,
      }
    }
  }
  // A socket file nobody answers on would block the new sidecar.
  if (existsSync(sock) && !(await probeSidecar(sock))) {
    try {
      unlinkSync(sock)
    } catch {
      // best effort: the sidecar removes a stale socket itself
    }
  }
  const handle = await ensureSidecar(opts.waitMs ?? 8000)
  if (handle === null) {
    if (await probeSidecar(sock)) {
      return { ok: true, pid: null, message: `the sidecar is answering on ${sock}` }
    }
    return {
      ok: false,
      pid: null,
      message: `the sidecar did not come back on ${sock}; see ${sidecarLogFile()}`,
    }
  }
  handle.child.unref()
  return {
    ok: true,
    pid: handle.child.pid ?? null,
    message: `sidecar restarted pid=${handle.child.pid} socket=${sock}`,
  }
}

/** `wa sidecar start`: leave a sidecar running, unless one already answers. */
export async function startSidecar(): Promise<{ code: number; message: string }> {
  const sock = sidecarSocketPath()
  const handle = await ensureSidecar()
  if (handle === null) {
    return { code: 0, message: `sidecar already running socket=${sock}` }
  }
  // Detach from this CLI's event loop: the daemon owns the sidecar's lifetime
  // when it spawns one, while `wa sidecar start` leaves it up.
  handle.child.unref()
  return { code: 0, message: `sidecar started pid=${handle.child.pid} socket=${sock}` }
}

/**
 * `wa sidecar stop`: never signal a process wa did not spawn. Only the sidecar
 * recorded in the pid file, and only when it is a wa sidecar on our socket.
 */
export async function stopSidecar(): Promise<{ code: number; message: string }> {
  const sock = sidecarSocketPath()
  const holder = sidecarHolder(sock)
  if (holder) {
    try {
      process.kill(holder.pid, "SIGTERM")
    } catch {
      // already gone
    }
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && processAlive(holder.pid)) {
      await sleep(50)
    }
    return {
      code: 0,
      message: processAlive(holder.pid)
        ? `sidecar did not stop pid=${holder.pid}; stop it by hand (kill ${holder.pid})\n`
        : `sidecar stopped pid=${holder.pid}\n`,
    }
  }
  if (await probeSidecar(sock)) {
    return {
      code: 0,
      message: `the sidecar on ${sock} belongs to another wa installation; stop it by hand, then run \`wa sidecar start\`\n`,
    }
  }
  return { code: 0, message: "sidecar stopped\n" }
}
