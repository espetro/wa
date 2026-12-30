// Bounded child-process harness for CLI tests.
//
// Every spawned CLI gets its own HOME, XDG dirs, TMPDIR and WA_* paths, and
// every wait and teardown has a deadline. A failed assertion or a timed-out
// wait must never leave `wa watch` (or any other CLI child) running or keep
// the test runner's event loop alive.

import { spawn, type ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")

/** Generous enough for a loaded CI runner, short enough to fail fast on a hang. */
export const WAIT_TIMEOUT_MS = 15_000
/** Grace period for SIGINT/SIGTERM before escalating to SIGKILL. */
export const EXIT_GRACE_MS = 5_000

export interface ExitResult {
  code: number
  signal: NodeJS.Signals | null
}

export interface RunResult extends ExitResult {
  stdout: string
  stderr: string
}

export function makeIsoDir(prefix = "wa-cli-"): string {
  const iso = mkdtempSync(join(tmpdir(), prefix))
  for (const part of ["home", "state", "run", "cfg", "cache", "tmp"]) mkdirSync(join(iso, part), { recursive: true })
  return iso
}

export function isolatedCliEnv(iso: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    ...process.env,
    HOME: join(iso, "home"),
    XDG_STATE_HOME: join(iso, "state"),
    XDG_RUNTIME_DIR: join(iso, "run"),
    XDG_CONFIG_HOME: join(iso, "cfg"),
    XDG_CACHE_HOME: join(iso, "cache"),
    TMPDIR: join(iso, "tmp"),
    WA_HUB_ADDR: join(iso, "run", "hub.addr"),
    WA_SIDECAR_ADDR: join(iso, "run", "sidecar.addr"),
    WA_SESSION_DB: join(iso, "state", "session.db"),
    WA_AUTOSTART: "0",
    ...extra,
  }
}

function waitForExit(child: ChildProcess): Promise<ExitResult> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode ?? -1, signal: child.signalCode })
  }
  return new Promise((resolveExit) => {
    child.once("close", (code, signal) => resolveExit({ code: code ?? -1, signal }))
  })
}

/**
 * Stop a child we spawned: send `signal`, wait up to `graceMs`, then SIGKILL
 * and wait for reaping. Only ever signals `child`, never a pid from disk.
 */
export async function stopChild(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGTERM",
  graceMs = EXIT_GRACE_MS,
): Promise<ExitResult> {
  const done = waitForExit(child)
  if (child.exitCode !== null || child.signalCode !== null) return done
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const escalated = new Promise<never>((_, reject) => {
    killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      killTimer = setTimeout(() => {
        reject(new Error(`child pid=${child.pid} still running ${graceMs}ms after SIGKILL`))
      }, graceMs)
    }, graceMs)
  })
  try {
    try {
      child.kill(signal)
    } catch {}
    return await Promise.race([done, escalated])
  } finally {
    if (killTimer) clearTimeout(killTimer)
  }
}

interface Waiter {
  match: (stdout: string) => boolean
  settle: (err?: Error) => void
}

export interface SpawnedCli {
  child: ChildProcess
  iso: string
  stdout: () => string
  stderr: () => string
  done: Promise<ExitResult>
  waitFor: (match: (stdout: string) => boolean, what: string, timeoutMs?: number) => Promise<void>
  stop: (signal?: NodeJS.Signals, graceMs?: number) => Promise<ExitResult>
  dispose: () => Promise<void>
}

export function spawnCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  opts: { stdin?: "ignore" | "pipe" } = {},
): SpawnedCli {
  const iso = makeIsoDir()
  const child = spawn(process.execPath, [MAIN, ...args], {
    env: isolatedCliEnv(iso, env),
    stdio: [opts.stdin ?? "ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  const waiters = new Set<Waiter>()
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
    for (const waiter of [...waiters]) {
      if (waiter.match(stdout)) waiter.settle()
    }
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
  })
  const done = waitForExit(child)
  void done.then(() => {
    for (const waiter of [...waiters]) {
      waiter.settle(new Error(`CLI exited before expected output (code=${child.exitCode}, signal=${child.signalCode}): ${stdout} ${stderr}`))
    }
  })

  const waitFor = (match: (s: string) => boolean, what: string, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> => {
    if (match(stdout)) return Promise.resolve()
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.reject(new Error(`CLI already exited (code=${child.exitCode}, signal=${child.signalCode}) waiting for ${what}: ${stdout} ${stderr}`))
    }
    return new Promise<void>((resolveWait, reject) => {
      const timer = setTimeout(() => {
        waiter.settle(new Error(`timeout after ${timeoutMs}ms waiting for ${what}: ${stdout} ${stderr}`))
      }, timeoutMs)
      const waiter: Waiter = {
        match,
        settle: (err) => {
          clearTimeout(timer)
          waiters.delete(waiter)
          if (err) reject(err)
          else resolveWait()
        },
      }
      waiters.add(waiter)
    })
  }

  let disposed = false
  const dispose = async () => {
    if (disposed) return
    disposed = true
    try {
      await stopChild(child)
    } finally {
      for (const waiter of [...waiters]) waiter.settle(new Error("CLI harness disposed"))
      rmSync(iso, { recursive: true, force: true })
    }
  }

  return {
    child,
    iso,
    stdout: () => stdout,
    stderr: () => stderr,
    done,
    waitFor,
    stop: (signal = "SIGINT", graceMs = EXIT_GRACE_MS) => stopChild(child, signal, graceMs),
    dispose,
  }
}

/** Run a CLI command to completion with a hard deadline; always reaps the child. */
export async function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  timeoutMs = WAIT_TIMEOUT_MS,
): Promise<RunResult> {
  const proc = spawnCli(args, env)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`CLI ${args.join(" ")} timed out after ${timeoutMs}ms: ${proc.stdout()} ${proc.stderr()}`))
    }, timeoutMs)
  })
  try {
    const exit = await Promise.race([proc.done, deadline])
    return { ...exit, stdout: proc.stdout(), stderr: proc.stderr() }
  } finally {
    if (timer) clearTimeout(timer)
    await proc.dispose()
  }
}

/**
 * Run a CLI command in an isolation the caller owns.
 *
 * Several commands in a row have to see what the previous one wrote, so the
 * test needs one directory for the whole sequence, not one per command.
 */
export async function runCliIn(
  iso: string,
  args: string[],
  env: Record<string, string | undefined> = {},
  timeoutMs = WAIT_TIMEOUT_MS,
): Promise<RunResult> {
  const child = spawn(process.execPath, [MAIN, ...args], {
    env: isolatedCliEnv(iso, env),
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`CLI ${args.join(" ")} timed out after ${timeoutMs}ms: ${stdout} ${stderr}`))
    }, timeoutMs)
  })
  try {
    const exit = await Promise.race([waitForExit(child), deadline])
    return { ...exit, stdout, stderr }
  } finally {
    if (timer) clearTimeout(timer)
    await stopChild(child)
  }
}
