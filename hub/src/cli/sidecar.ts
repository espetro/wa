// `wa sidecar status|start|stop|restart` and sidecar supervision for the hub
// daemon.
//
// The hub only ever talks to a sidecar on wa's own published endpoint
// (`<stateDir>/sidecar.addr`). If that endpoint already answers, the hub
// attaches to it and never kills or replaces it.
//
// The sidecar that wa itself spawned is recorded in `sidecar.pid`. That file
// is what makes `wa sidecar restart` possible without ever signalling a
// process wa does not own: a pid that is not a wa sidecar on our endpoint is
// never touched.

import { closeSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { stateDir } from "./paths.ts"
import { isWindows, mkdirSecure } from "../platform.ts"
import {
  requestSidecarShutdown,
  spawnSidecar,
  sidecarPidFile,
  type SidecarHandle,
} from "../sidecar/supervisor.ts"

/** Re-export sidecarPidFile from supervisor for CLI and tests. */
export { sidecarPidFile }
import { readSidecarAddr, sidecarAddrPath, type SidecarEndpointState } from "../sidecar/addr.ts"
import { probeEndpoint } from "../hubaddr.ts"
import { WaSidecar } from "../adapters/wa-sidecar.ts"
import { processCommand } from "./daemon.ts"

/** The log of the sidecar wa spawned. */
export function sidecarLogFile(): string {
  return join(stateDir(), "sidecar.log")
}

/** A live sidecar that wa spawned. */
export interface SidecarHolder {
  pid: number
  command: string
}

/** True when the pid names a live process. */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
 * True when the process is a wa sidecar serving this endpoint.
 *
 * The command line has to name the endpoint file and the serve command: a
 * pid that was recycled by the operating system, or a process of another
 * tool, never matches.
 */
export async function looksLikeWaSidecar(
  pid: number,
  endpointFile: string,
  cmd: string | null = null,
): Promise<boolean> {
  if (cmd === null) cmd = await processCommand(pid)
  if (!Number.isInteger(pid) || pid <= 0 || cmd === null) return false
  const trimmed = cmd.trim()
  if (!trimmed.includes(endpointFile)) return false
  if (!/(^|\s|\/|\\)wa-sidecar(\.exe)?(\s|$)/.test(trimmed)) return false
  return /(^|\s)serve(\s|$)/.test(trimmed)
}

/**
 * The live sidecar that wa spawned, when there is one.
 *
 * Returns null when no sidecar of ours is alive, when the pid file is stale,
 * or when the process on it is not a wa sidecar on this endpoint.
 */
export async function sidecarHolder(endpointFile: string = sidecarAddrPath()): Promise<SidecarHolder | null> {
  const pid = readSidecarPid()
  if (pid === null) return null
  if (!alive(pid)) return null
  const cmd = await processCommand(pid)
  if (!(await looksLikeWaSidecar(pid, endpointFile, cmd))) return null
  return { pid, command: cmd ?? "" }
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

/**
 * True when the sidecar answers on its published endpoint.
 *
 * The handshake proves the endpoint is the sidecar and not something else.
 */
export async function probeSidecar(timeoutMs = 1500): Promise<boolean> {
  const state = await probeSidecarEndpoint(timeoutMs)
  return state.kind === "alive"
}

/** What a client finds at the sidecar's published endpoint. */
export function probeSidecarEndpoint(timeoutMs = 1500): Promise<SidecarEndpointState> {
  return probeEndpoint(sidecarAddrPath(), { timeoutMs })
}

/**
 * Ensures a sidecar is reachable. If one is already listening, returns null
 * (the caller must not stop it). Otherwise spawns the embedded sidecar and
 * waits up to `waitMs` for its endpoint.
 */
export async function ensureSidecar(waitMs = 0): Promise<SidecarHandle | null> {
  // The sidecar is extracted from the payload and opens its session database
  // before it publishes the endpoint, so the wait is longer than a connect.
  const limit = waitMs > 0 ? waitMs : isWindows() ? 30_000 : 20_000
  if (await probeSidecar()) return null

  mkdirSecure(stateDir())
  const logFd = openSync(join(stateDir(), "sidecar.log"), "a", 0o600)
  let handle: SidecarHandle
  try {
    handle = await spawnSidecar({ logFd })
  } finally {
    closeSync(logFd)
  }
  const deadline = Date.now() + limit
  while (Date.now() < deadline) {
    if (handle.child.exitCode !== null) break
    if (await probeSidecar()) return handle
    await sleep(100)
  }
  await handle.stop()
  return null
}

/**
 * Starts a sidecar and leaves it running.
 *
 * The daemon owns the sidecar's lifetime when it spawns one, while
 * `wa sidecar start` leaves it up.
 */
async function startSidecarInternal(): Promise<number | null> {
  const handle = await ensureSidecar()
  if (handle === null) return null
  handle.child.unref()
  return handle.child.pid ?? null
}

/**
 * Stops the sidecar wa spawned.
 *
 * Only the sidecar in our pid file is ever signalled, and only after its
 * command line proves that it is a wa sidecar on our endpoint. A sidecar
 * that wa did not start is left alone.
 */
async function stopOurSidecar(endpointFile: string): Promise<number> {
  const holder = await sidecarHolder(endpointFile)
  if (holder === null) {
    if (await probeSidecar()) {
      process.stdout.write(
        `the sidecar on ${endpointFile} was not started by wa; stop it by hand\n`,
      )
      return 1
    }
    process.stdout.write("sidecar not running\n")
    return 0
  }
  // The sidecar is asked to stop over its own transport: a signal is not
  // deliverable on every platform.
  await requestSidecarShutdown()
  if (!(await waitForPidGone(holder.pid, 5_000))) {
    try {
      process.kill(holder.pid, "SIGTERM")
    } catch {
      // best effort
    }
    if (!(await waitForPidGone(holder.pid, 5_000))) {
      process.stdout.write(
        `sidecar did not stop pid=${holder.pid}; stop it by hand (kill ${holder.pid})\n`,
      )
      return 1
    }
  }
  process.stdout.write(`sidecar stopped pid=${holder.pid}\n`)
  return 0
}

/** Waits until the pid names no live process any more. */
async function waitForPidGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!alive(pid)) return true
    if (Date.now() >= deadline) return false
    await sleep(100)
  }
}

/** One line about the state of the sidecar's endpoint. */
function describeSidecarState(state: SidecarEndpointState): string {
  switch (state.kind) {
    case "missing":
      return "no-endpoint-published"
    case "unreadable":
      return `unreadable=${state.detail ?? "unknown reason"}`
    case "published":
      return "published-nothing-answering"
    case "refused":
      return "transport-token-refused"
    case "alive":
      return "answering"
  }
}

export async function runSidecarCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? "status"
  const endpointFile = sidecarAddrPath()
  switch (sub) {
    case "status": {
      const state = await probeSidecarEndpoint()
      if (state.kind !== "alive") {
        process.stdout.write(
          `sidecar stopped endpoint-file=${endpointFile} ${describeSidecarState(state)}\n`,
        )
        return 3
      }
      const sc = new WaSidecar({ timeoutMs: 2000 })
      try {
        const st = await sc.status()
        const where = state.addr ? `${state.addr.host}:${state.addr.port}` : "-"
        const paired = st.paired === undefined ? "unknown" : String(st.paired)
        process.stdout.write(
          `sidecar running endpoint=${where} endpoint-file=${endpointFile} connected=${st.connected} paired=${paired} send_allowed=${st.capabilities.send}\n`,
        )
        return 0
      } catch (e) {
        process.stdout.write(
          `sidecar endpoint busy endpoint-file=${endpointFile} error=${e instanceof Error ? e.message : String(e)}\n`,
        )
        return 0
      } finally {
        await sc.close()
      }
    }
    case "start": {
      const pid = await startSidecarInternal()
      if (pid === null) {
        process.stdout.write(`sidecar already running endpoint-file=${endpointFile}\n`)
        return 0
      }
      process.stdout.write(`sidecar started pid=${pid} endpoint-file=${endpointFile}\n`)
      return 0
    }
    case "stop": {
      return await stopOurSidecar(endpointFile)
    }
    case "restart": {
      const stopped = await stopOurSidecar(endpointFile)
      if (stopped !== 0) return stopped
      const pid = await startSidecarInternal()
      if (pid === null) {
        process.stdout.write(`sidecar already running endpoint-file=${endpointFile}\n`)
        return 0
      }
      process.stdout.write(`sidecar restarted pid=${pid} endpoint-file=${endpointFile}\n`)
      return 0
    }
    default:
      process.stderr.write("usage: wa sidecar status|start|stop|restart\n")
      return 1
  }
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
 * It works when the endpoint file is gone, when the endpoint file is stale and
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
  opts: { endpointFile?: string; waitMs?: number } = {},
): Promise<SidecarRepair> {
  const epFile = opts.endpointFile ?? sidecarAddrPath()
  const holder = await sidecarHolder(epFile)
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
        message: `pid ${pid} holds the sidecar endpoint but it is not a wa sidecar of this installation; stop it by hand (kill ${pid}) and run \`wa sidecar restart\` again`,
      }
    }
  }
  // An endpoint file nobody answers on would block the new sidecar.
  try {
    const state = await probeEndpoint(epFile, { timeoutMs: 100 })
    if (state.kind === "published" || state.kind === "refused") {
      // best effort: the sidecar removes a stale endpoint itself
    }
  } catch {
    // ignore
  }
  const handle = await ensureSidecar(opts.waitMs ?? 8000)
  if (handle === null) {
    if (await probeSidecar()) {
      return { ok: true, pid: null, message: `the sidecar is answering on ${epFile}` }
    }
    return {
      ok: false,
      pid: null,
      message: `the sidecar did not come back on ${epFile}; see ${sidecarLogFile()}`,
    }
  }
  handle.child.unref()
  return {
    ok: true,
    pid: handle.child.pid ?? null,
    message: `sidecar restarted pid=${handle.child.pid} endpoint-file=${epFile}`,
  }
}

/** `wa sidecar start`: leave a sidecar running, unless one already answers. */
export async function startSidecar(): Promise<{ code: number; message: string }> {
  const endpointFile = sidecarAddrPath()
  const pid = await startSidecarInternal()
  if (pid === null) {
    return { code: 0, message: `sidecar already running endpoint-file=${endpointFile}` }
  }
  return { code: 0, message: `sidecar started pid=${pid} endpoint-file=${endpointFile}` }
}

/**
 * `wa sidecar stop`: never signal a process wa did not spawn. Only the sidecar
 * recorded in the pid file, and only when it is a wa sidecar on our endpoint.
 */
export async function stopSidecar(): Promise<{ code: number; message: string }> {
  const endpointFile = sidecarAddrPath()
  const code = await stopOurSidecar(endpointFile)
  if (code === 0) {
    return { code: 0, message: "sidecar stopped\n" }
  }
  if (code === 1) {
    const holder = await sidecarHolder(endpointFile)
    if (holder === null && (await probeSidecar())) {
      return {
        code: 0,
        message: `the sidecar on ${endpointFile} belongs to another wa installation; stop it by hand, then run \`wa sidecar start\`\n`,
      }
    }
    return { code: 1, message: `sidecar did not stop; stop it by hand\n` }
  }
  return { code: code, message: "sidecar not running\n" }
}