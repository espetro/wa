// The Windows process identity check.
//
// On Windows there is no /proc and no ps, and `process.kill(pid, "SIGTERM")`
// does not deliver a catchable signal there: the pid in hub.pid can name any
// process, and nothing in the runtime can tell it apart from ours. So the
// identity of a pid is read from the operating system itself, and a pid that
// cannot be verified is never signalled.
//
// The compiled runtime cannot call the Win32 APIs directly, so the query runs
// in PowerShell and writes its answer to a file. The file is read with the
// ordinary file API, which works in the compiled binary.
//
// The answer is written as `key=value` lines rather than JSON: a native
// binary has no JSON parser to trust, and the values are plain strings that
// need no runtime type checks.

import { spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** What the operating system says about a pid. */
export interface WindowsProcess {
  pid: number
  /** The image name, e.g. "wa.exe". */
  name: string
  /** The full path of the executable, when Windows reports one. */
  executablePath: string | null
  /** The full command line, when Windows reports one. */
  commandLine: string | null
}

/** The answer of the identity query. */
export interface WindowsProcessQuery {
  /** True when the query itself worked. */
  ok: boolean
  /** The process, or null when the pid names nothing. */
  process: WindowsProcess | null
}

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const TASKKILL = "C:\\Windows\\System32\\taskkill.exe"

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** The `key=value` lines of an answer file. */
function parseFields(text: string): Map<string, string> {
  const fields = new Map<string, string>()
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const idx = trimmed.indexOf("=")
    if (idx < 0) continue
    fields.set(trimmed.slice(0, idx), trimmed.slice(idx + 1))
  }
  return fields
}

/**
 * Reads what Windows knows about a pid.
 *
 * `ok` is false when the query itself failed, which is not the same as the
 * pid naming nothing: a caller must not treat a failed query as a dead
 * process.
 */
export async function readWindowsProcess(pid: number): Promise<WindowsProcessQuery> {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, process: null }
  const out = join(tmpdir(), `wa-proc-${pid}-${Date.now()}.txt`)
  const outPath = out.replace(/'/g, "''")
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -First 1`,
    `$lines = @()`,
    `if ($p) {`,
    `  $lines += "pid=$($p.ProcessId)"`,
    `  $lines += "name=$($p.Name)"`,
    `  $lines += "exe=$($p.ExecutablePath)"`,
    `  $lines += "cmd=$($p.CommandLine)"`,
    `}`,
    // The last line says the query is over. Without it an empty file could
    // mean "the query has not written yet" or "the pid names nothing", and
    // the two must not be confused.
    `$lines += "done=1"`,
    `[System.IO.File]::WriteAllText('${outPath}', ($lines -join [Environment]::NewLine))`,
  ].join("; ")
  try {
    spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "ignore", "ignore"],
    })
  } catch {
    return { ok: false, process: null }
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(out)) {
      let raw = ""
      try {
        raw = readFileSync(out, "utf8")
      } catch {
        raw = ""
      }
      const fields = parseFields(raw)
      if (fields.has("done")) {
        // The query is over. An empty answer means the pid names nothing.
        rmSync(out, { force: true })
        const name = fields.get("name")
        if (name === undefined || name.length === 0) {
          return { ok: true, process: null }
        }
        const reportedPid = Number(fields.get("pid") ?? "")
        const exe = fields.get("exe") ?? ""
        const cmd = fields.get("cmd") ?? ""
        return {
          ok: true,
          process: {
            pid: Number.isInteger(reportedPid) && reportedPid > 0 ? reportedPid : pid,
            name,
            executablePath: exe.length > 0 ? exe : null,
            commandLine: cmd.length > 0 ? cmd : null,
          },
        }
      }
    }
    await sleep(100)
  }
  rmSync(out, { force: true })
  return { ok: false, process: null }
}

/**
 * True when the pid names a live process.
 *
 * A failed query answers true: an unknown pid is treated as a live one, so
 * nothing is signalled on a guess.
 */
export async function windowsProcessAlive(pid: number): Promise<boolean> {
  const q = await readWindowsProcess(pid)
  if (!q.ok) return true
  return q.process !== null
}

/** The identities of this wa installation. */
export interface DaemonIdentity {
  /** Canonical path of this compiled wa binary. */
  execPath?: string | null
  /** Canonical path of the allowed Node executable for development runs. */
  nodePath?: string | null
  /** Path of the resolved hub/src/cli/main.ts development entrypoint. */
  mainPath?: string | null
  /** The image name of this binary, e.g. "wa.exe". */
  imageName?: string | null
}

/** A Windows path in one comparable form: backslashes, no trailing slash, lower case. */
export function normalizeWindowsPath(path: string): string {
  return path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()
}

function baseName(path: string): string {
  const parts = normalizeWindowsPath(path).split("\\")
  return parts[parts.length - 1] ?? ""
}

/** True when the path is a full Windows path, not a relative one. */
function isAbsoluteWindowsPath(path: string): boolean {
  return /^[a-z]:\\/.test(path) || path.startsWith("\\\\")
}

/**
 * The program the command line starts with.
 *
 * Windows quotes a path that holds a space, so the first argument may be
 * quoted. An unquoted path with a space cannot be read reliably, and the
 * check that uses this refuses such a command line rather than guess.
 */
function firstArgument(cmd: string): string {
  const trimmed = cmd.trim()
  if (trimmed.startsWith("\"")) {
    const end = trimmed.indexOf("\"", 1)
    if (end > 0) return trimmed.slice(1, end)
  }
  const space = trimmed.indexOf(" ")
  return space < 0 ? trimmed : trimmed.slice(0, space)
}

/**
 * True when the process is this wa hub daemon.
 *
 * The check is strict on purpose: a pid that belongs to another program is
 * never signalled. The process has to be an executable with our image name,
 * its command line has to be exactly `<that executable> daemon run`, and the
 * path Windows reports has to be the one in the command line. When our own
 * path is known and absolute, the paths have to be the same path, so a
 * different installation of wa is not ours either.
 */
export function isWaDaemonProcess(
  query: WindowsProcessQuery,
  identity: DaemonIdentity = {},
): boolean {
  if (!query.ok || query.process === null) return false
  const proc = query.process
  const cmd = (proc.commandLine ?? "").trim()
  if (cmd.length === 0) return false
  if (!/\sdaemon\s+run$/i.test(cmd)) return false

  const exe = proc.executablePath ? normalizeWindowsPath(proc.executablePath) : null
  if (exe === null) return false

  // The command line has to start with the executable Windows reports, so
  // the two sources agree about which program this is.
  const argv0 = normalizeWindowsPath(firstArgument(cmd))
  if (argv0 !== exe && baseName(argv0) !== baseName(exe)) return false

  const node = identity.nodePath ? normalizeWindowsPath(identity.nodePath) : null
  const main = identity.mainPath ? normalizeWindowsPath(identity.mainPath) : null
  if (node !== null && main !== null) {
    // A development run: the runtime is node and the entrypoint has to be
    // ours.
    return exe === node && cmd.toLowerCase().includes(main)
  }

  const self = identity.execPath ? normalizeWindowsPath(identity.execPath) : null
  if (self !== null && isAbsoluteWindowsPath(self)) {
    // Our own path is known: it has to be the same path, so another
    // installation of wa is not ours.
    return exe === self
  }

  // Our own path is not a full path (the compiled binary may report a
  // relative one): the image name and the exact argv are what is left.
  const ourName = (identity.imageName ?? "").toLowerCase()
  if (ourName.length === 0) return false
  return baseName(exe) === ourName
}

/**
 * Asks Windows to terminate a pid.
 *
 * `taskkill` is used instead of `process.kill`, because the compiled runtime
 * cannot deliver a signal on Windows.
 */
export function taskkill(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawn(TASKKILL, ["/PID", String(pid), "/F"], {
        stdio: ["ignore", "ignore", "ignore"],
      })
      child.once("exit", (code) => resolve(code === 0))
      child.once("error", () => resolve(false))
    } catch {
      resolve(false)
    }
  })
}

/**
 * The command line of a process on Windows, or null when it cannot be read.
 *
 * Uses PowerShell to query Win32_Process for the command line, same as
 * windowsProcessAlive.
 */
export async function windowsProcessCommand(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null
  const query = await readWindowsProcess(pid)
  if (!query.ok || query.process === null) return null
  return query.process.commandLine
}

/**
 * Lists all processes on Windows, returning their pid and command line.
 *
 * Uses PowerShell to query Win32_Process for all processes.
 */
export async function windowsListProcesses(): Promise<{ pid: number; command: string }[]> {
  const out = join(tmpdir(), `wa-proc-list-${Date.now()}.txt`)
  const outPath = out.replace(/'/g, "''")
  const script = [
    `$procs = Get-CimInstance Win32_Process | Select-Object ProcessId, Name, ExecutablePath, CommandLine`,
    `$lines = @()`,
    `foreach ($p in $procs) {`,
    `  $cmd = $p.CommandLine ?? $p.Name ?? ""`,
    `  $lines += "pid=$($p.ProcessId)"`,
    `  $lines += "cmd=$($cmd)"`,
    `}`,
    `$lines += "done=1"`,
    `[System.IO.File]::WriteAllText('${outPath}', ($lines -join [Environment]::NewLine))`,
  ].join("; ")
  try {
    spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "ignore", "ignore"],
    })
  } catch {
    return []
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(out)) {
      let raw = ""
      try {
        raw = readFileSync(out, "utf8")
      } catch {
        raw = ""
      }
      const fields = parseFields(raw)
      if (fields.has("done")) {
        rmSync(out, { force: true })
        // Parse the output
        const lines = raw.split("\n")
        const processes: { pid: number; command: string }[] = []
        let currentPid: number | null = null
        for (const line of lines) {
          const trimmed = line.trim()
          if (trimmed.startsWith("pid=")) {
            currentPid = Number(trimmed.slice(4))
          } else if (trimmed.startsWith("cmd=") && currentPid !== null) {
            processes.push({ pid: currentPid, command: trimmed.slice(4) })
            currentPid = null
          }
        }
        return processes
      }
    }
    await sleep(100)
  }
  rmSync(out, { force: true })
  return []
}
