// `wa daemon run|start|stop|status|restart` and ensureHub(): auto-start the hub when its endpoint is down.

import { spawn, execFileSync } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { stateDir } from "./paths.ts"
import { hubAddrPath, probeEndpoint, readHubAddr, type EndpointState } from "../hubaddr.ts"
import { isWindows, mkdirSecure } from "../platform.ts"
import { HubClient } from "./hubclient.ts"
import {
  isWaDaemonProcess,
  readWindowsProcess,
  taskkill,
  windowsProcessAlive,
  windowsProcessCommand,
  type DaemonIdentity,
} from "./winproc.ts"

const pidFile = () => join(stateDir(), "hub.pid")
const logFile = () => join(stateDir(), "hub.log")

/**
 * What a client finds at the hub's published endpoint.
 *
 * The states are named so that every caller can say the same thing: no
 * endpoint file, an endpoint file that names a port where nothing answers,
 * an endpoint that refuses the transport token, and an endpoint that answers.
 */
export function hubEndpointState(timeoutMs = 1500): Promise<EndpointState> {
  return probeEndpoint(hubAddrPath(), { timeoutMs })
}

/** True when the hub answers on its published endpoint. */
export async function probe(timeoutMs = 1500): Promise<boolean> {
  const state = await hubEndpointState(timeoutMs)
  return state.kind === "alive"
}

/** How the hub endpoint is named in a message: the host and the port. */
export function hubLabel(endpoint: string): string {
  const addr = readHubAddr(hubAddrPath())
  return addr ? `${addr.host}:${addr.port}` : endpoint
}

/**
 * One line about the state of the hub's endpoint.
 *
 * The states are told apart on purpose: "no endpoint published" is not the
 * same as "endpoint published, nothing answering", and neither is the same as
 * "the token was refused".
 */
export function describeDaemonState(state: EndpointState): string {
  const where = state.addr ? `${state.addr.host}:${state.addr.port}` : "-"
  switch (state.kind) {
    case "missing":
      return `stopped endpoint-file=${state.path} no-endpoint-published`
    case "unreadable":
      return `stopped endpoint-file=${state.path} unreadable=${state.detail ?? "unknown reason"}`
    case "published":
      return `stopped endpoint=${where} endpoint-file=${state.path} published-nothing-answering`
    case "refused":
      return `stopped endpoint=${where} endpoint-file=${state.path} transport-token-refused`
    case "alive":
      return `running endpoint=${where} endpoint-file=${state.path}`
  }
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
 * True when the pid names a live process, on any platform.
 *
 * On Windows the pid in hub.pid can name any process, so the operating system
 * has to be asked; the query runs in PowerShell, which does not exist
 * elsewhere, so it is never run on another platform.
 */
async function processAlive(pid: number): Promise<boolean> {
  if (isWindows()) return windowsProcessAlive(pid)
  return alive(pid)
}

/**
 * The command line of a process, or null when it cannot be read.
 * Linux: /proc/<pid>/cmdline. Windows: PowerShell query. Elsewhere (macOS): `ps -o command=`.
 */
export async function processCommand(pid: number): Promise<string | null> {
  if (isWindows()) return windowsProcessCommand(pid)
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

/** The three identities that belong to this wa installation. */
export interface ResolvedIdentity {
  execPath: string | null
  nodePath: string | null
  mainPath: string | null
}

function selfIdentity(): ResolvedIdentity {
  const exe = canonicalPath(process.execPath)
  const mainPath = canonicalPath(resolve(import.meta.dirname, "main.ts"))
  if (runningScript() !== null) return { execPath: null, nodePath: exe, mainPath }
  return { execPath: exe, nodePath: null, mainPath }
}

/**
 * The identity of this wa installation, as the Windows check needs it.
 *
 * The image name is the name of the running binary: the compiled runtime may
 * report a relative path, and the image name is what tells two programs
 * apart when the path cannot.
 */
function windowsIdentity(): DaemonIdentity {
  const self = selfIdentity()
  const name = (process.argv[0] ?? "").split(/[\\/]/).pop() ?? ""
  return {
    execPath: self.execPath,
    nodePath: self.nodePath,
    mainPath: self.mainPath,
    imageName: name.length > 0 ? name : null,
  }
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
export async function looksLikeWaDaemon(
  pid: number,
  cmd: string | null = null,
  identity: DaemonIdentity = {},
): Promise<boolean> {
  if (cmd === null) cmd = await processCommand(pid)
  if (!Number.isInteger(pid) || pid <= 0 || cmd === null) return false
  const trimmed = cmd.trim()
  const suffix = " daemon run"
  if (!trimmed.endsWith(suffix)) return false
  const head = trimmed.slice(0, -suffix.length)
  if (head.length === 0) return false

  const self = selfIdentity()
  const expected: ResolvedIdentity = {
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

/** Start the hub detached and wait (up to waitMs) for its endpoint. */
export async function startDetached(waitMs = 0): Promise<boolean> {
  // The daemon extracts the sidecar and opens its session database before it
  // answers, so the wait is longer there.
  const limit = waitMs > 0 ? waitMs : isWindows() ? 45_000 : 20_000
  if (await probe()) return true
  mkdirSecure(stateDir())
  const out = openSync(logFile(), "a", 0o600)
  const [cmd, ...rest] = selfArgv(["daemon", "run"])
  const child = spawn(cmd, rest, { detached: true, stdio: ["ignore", out, out] })
  child.unref()
  closeSync(out)
  if (child.pid) writeFileSync(pidFile(), String(child.pid), { mode: 0o600 })
  const deadline = Date.now() + limit
  while (Date.now() < deadline) {
    if (await probe()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

/** Make sure a hub is reachable; start one if not. */
export async function ensureHub(): Promise<boolean> {
  return (await probe()) || (await startDetached())
}

/** The human token the daemon wrote, or null when there is none. */
function readHumanToken(): string | null {
  try {
    const raw = readFileSync(join(stateDir(), "human.token"), "utf8").trim()
    return raw.length > 0 ? raw : null
  } catch {
    return null
  }
}

/**
 * Asks the running daemon to stop over its transport.
 *
 * On Windows no signal reaches the daemon: `process.kill(pid, "SIGTERM")`
 * does not deliver a catchable one there, and the daemon's own SIGTERM
 * handler never fires. The request over the transport does.
 */
async function requestDaemonStop(): Promise<boolean> {
  const token = readHumanToken()
  if (!token) return false
  const client = new HubClient({ token })
  try {
    await client.call("daemon.stop")
    return true
  } catch {
    return false
  } finally {
    client.close()
  }
}

/** Waits until the pid names no live process any more. */
async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await processAlive(pid))) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 500))
  }
}

/**
 * Waits until the daemon is gone.
 *
 * The daemon is gone when the operating system says the pid names no live
 * process, or when it has closed its published endpoint: a daemon that
 * closed its transport is on its way out.
 */
async function waitForDaemonGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await processAlive(pid))) return true
    if (!existsSync(hubAddrPath())) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 500))
  }
}

/**
 * `wa daemon stop` on Windows.
 *
 * The daemon is asked to stop over its transport first. Only when it does
 * not answer may it be killed, and then only after its identity has been
 * verified: a pid that belongs to another program is never touched.
 */
async function stopWindowsDaemon(): Promise<number> {
  const pid = readPid()
  if (pid === null) {
    process.stdout.write("hub not running\n")
    return 0
  }
  if (!(await windowsProcessAlive(pid))) {
    try {
      unlinkSync(pidFile())
    } catch {}
    process.stdout.write("hub not running\n")
    return 0
  }
  if (await requestDaemonStop()) {
    if (await waitForDaemonGone(pid, 30_000)) {
      try {
        unlinkSync(pidFile())
      } catch {}
      process.stdout.write("hub stopped\n")
      return 0
    }
    process.stdout.write(`hub did not stop; see ${logFile()}\n`)
    return 1
  }
  // The daemon did not answer. It may still be stopped, but only after the
  // operating system has confirmed that the pid is this wa daemon.
  const query = await readWindowsProcess(pid)
  if (!isWaDaemonProcess(query, windowsIdentity())) {
    const what = query.process
      ? `${query.process.name} (${query.process.executablePath ?? "unknown path"})`
      : "a process that could not be identified"
    process.stdout.write(`refusing to stop pid ${pid}: it is not this wa daemon (${what})\n`)
    process.stdout.write(`stop it by hand with: taskkill /PID ${pid} /F\n`)
    return 1
  }
  if (!(await taskkill(pid))) {
    process.stdout.write(`could not stop pid ${pid}; stop it by hand with: taskkill /PID ${pid} /F\n`)
    return 1
  }
  if (!(await waitForProcessExit(pid, 15_000))) {
    process.stdout.write(`hub did not stop; see ${logFile()}\n`)
    return 1
  }
  try {
    unlinkSync(pidFile())
  } catch {}
  process.stdout.write("hub stopped\n")
  return 0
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
 * a pid wa cannot prove is its own daemon is never signalled. A stale pid
 * file is removed either way.
 */
export async function stopOwnedDaemon(): Promise<StopOutcome> {
  const pid = readPid()
  if (pid === null || !alive(pid)) {
    removePidFile()
    return { outcome: "not-running" }
  }
  if (!(await looksLikeWaDaemon(pid))) {
    removePidFile()
    return { outcome: "refused", pid }
  }
  process.kill(pid, "SIGTERM")
  // Wait for the hub to release the endpoint and stop its sidecar, so no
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
      `a hub is already answering on ${hubAddrPath()} and wa does not own its pid file; not starting a second daemon\n`,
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
      const { ensureSidecar } = await import("./sidecar.ts")
      // The daemon owns the sidecar's lifetime. When the sidecar is gone, one
      // is started again: the sidecar publishes a new port when it restarts,
      // and the adapter resolves the endpoint on every attempt, so the daemon
      // follows it to the new port.
      let sidecar: { stop: () => Promise<void> } | null = null
      let ensuring: Promise<void> | null = null
      // One bring-up at a time: the network factory and the unreachable hook
      // can race, and two concurrent ensureSidecar calls could both spawn.
      const ensure = (): Promise<void> => {
        if (ensuring === null) {
          ensuring = (async () => {
            try {
              const handle = await ensureSidecar()
              if (handle !== null) {
                // A stop that began while the sidecar was still coming up
                // never sees this handle through `sidecar`; stop it here
                // instead of orphaning it.
                if (stopping) await handle.stop()
                else sidecar = handle
              }
            } finally {
              ensuring = null
            }
          })()
        }
        return ensuring
      }
      // The stop request comes over the transport: on Windows no signal
      // reaches the daemon, so it has to be asked to shut itself down.
      let stopping = false
      let daemonRef: { close: () => Promise<void> } | null = null
      const shutdown = () => {
        if (stopping) return
        stopping = true
        void (async () => {
          if (daemonRef) await daemonRef.close()
          if (sidecar) await sidecar.stop()
          process.exit(0)
        })()
      }
      const daemon = await main({
        endpoint: hubAddrPath(),
        // The adapter resolves the endpoint: the published loopback endpoint.
        network: async () => {
          await ensure()
          // The adapter retries a missing endpoint forever inside its event
          // loop, so this factory runs once: when the sidecar's endpoint
          // file is gone, the hook is what brings a sidecar back.
          return new WaSidecar({ onUnreachable: () => ensure() })
        },
        onStopRequest: shutdown,
      })
      daemonRef = daemon
      process.stdout.write(`wa hub listening on ${hubLabel(daemon.endpoint)}\n`)
      process.on("SIGINT", shutdown)
      process.on("SIGTERM", shutdown)
      await new Promise<void>(() => {})
      return 0
    }
    case "start": {
      const ok = await startDetached()
      process.stdout.write(
        ok ? `hub running (${hubLabel(hubAddrPath())})\n` : `hub failed to start; see ${logFile()}\n`,
      )
      return ok ? 0 : 1
    }
    case "stop": {
      if (isWindows()) {
        return await stopWindowsDaemon()
      }
      const pid = readPid()
      if (pid === null || !alive(pid)) {
        try {
          unlinkSync(pidFile())
        } catch {}
        process.stdout.write("hub not running\n")
        return 0
      }
      if (!(await looksLikeWaDaemon(pid))) {
        try {
          unlinkSync(pidFile())
        } catch {}
        process.stdout.write(`hub not running (removed stale pid file for unrelated pid ${pid})\n`)
        return 0
      }
      // The daemon is asked to stop over its own transport first: that is
      // the only way the daemon learns it may go away and take its endpoint
      // file with it.
      if (await requestDaemonStop()) {
        if (await waitForDaemonGone(pid, 15_000)) {
          try {
            unlinkSync(pidFile())
          } catch {}
          process.stdout.write("hub stopped\n")
          return 0
        }
      } else {
        process.kill(pid, "SIGTERM")
      }
      // Wait for the hub to release the endpoint and stop its sidecar, so no
      // orphan process outlives the command.
      const deadline = Date.now() + 15_000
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
      const state = await hubEndpointState()
      process.stdout.write(`${describeDaemonState(state)}\n`)
      return state.kind === "alive" ? 0 : 3
    }
    default:
      process.stderr.write("usage: wa daemon run|start|stop|status\n")
      return 1
  }
}
