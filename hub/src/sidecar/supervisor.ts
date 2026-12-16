// Sidecar supervisor: extracts the embedded Go whatsmeow sidecar to a private,
// versioned cache under wa's state dir, then spawns it on wa's own socket.
//
// Safety rules:
// - Never connect to or kill a process on a socket we did not spawn.
// - If the sidecar socket already answers, leave it alone.
// - The extracted binary lives in `$XDG_STATE_HOME/wa/bin/<version>-<sha256>/`
//   with mode 0700 inside a 0700 directory.

import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { sidecarSocketPath, stateDir } from "../cli/paths.ts"
import { sessionDbPath } from "../onboard/onboard.ts"
import { SIDECAR_GZIP_BASE64_CHUNKS, SIDECAR_SHA256 } from "./payload.ts"

export interface SidecarHandle {
  child: ChildProcess
  binaryPath: string
  socket: string
  stop: () => Promise<void>
}

/** Extracts (once) and returns the path to the embedded sidecar binary. */
export function extractSidecar(state: string = stateDir()): string {
  const dir = join(state, "bin", `${SIDECAR_SHA256.slice(0, 16)}`)
  const dest = join(dir, process.platform === "win32" ? "wa-sidecar.exe" : "wa-sidecar")
  if (existsSync(dest)) {
    const digest = createHash("sha256").update(readFileSync(dest)).digest("hex")
    if (digest === SIDECAR_SHA256) return dest
  }
  const bytes = gunzipSync(Buffer.from(SIDECAR_GZIP_BASE64_CHUNKS.join(""), "base64"))
  const digest = createHash("sha256").update(bytes).digest("hex")
  if (digest !== SIDECAR_SHA256) {
    throw new Error(`embedded sidecar checksum mismatch: expected ${SIDECAR_SHA256}, got ${digest}`)
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
  const tmp = `${dest}.tmp-${process.pid}`
  writeFileSync(tmp, bytes, { mode: 0o700 })
  try {
    chmodSync(tmp, 0o700)
  } catch {}
  renameSync(tmp, dest)
  return dest
}

/** Resolves the sidecar binary: WA_SIDECAR_BIN override, else the embedded payload. */
export function sidecarBinaryPath(): string {
  const override = process.env.WA_SIDECAR_BIN
  if (override) return override
  return extractSidecar()
}

/** Spawns the sidecar on wa's socket. Caller must ensure no sidecar is already running. */
export function spawnSidecar(opts: { logFd?: number } = {}): SidecarHandle {
  const binary = sidecarBinaryPath()
  const socket = sidecarSocketPath()
  const session = sessionDbPath()
  const args = ["serve", "--socket", socket, "--session-db", session]
  if (process.env.WA_SIDECAR_ALLOW_SEND === "1") args.push("--allow-send")
  if (process.env.WA_SIDECAR_DEBUG === "1") args.push("--debug")
  const child = opts.logFd !== undefined
    ? spawn(binary, args, {
        stdio: ["ignore", opts.logFd, opts.logFd],
        env: { ...process.env, WA_SIDECAR_SOCKET: socket, WA_SESSION_DB: session },
      })
    : spawn(binary, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, WA_SIDECAR_SOCKET: socket, WA_SESSION_DB: session },
      })
  if (opts.logFd === undefined && child.stderr) {
    child.stderr.on("data", () => {})
  }
  let stopped = false
  return {
    child,
    binaryPath: binary,
    socket,
    stop: () =>
      new Promise<void>((resolve) => {
        if (stopped || child.exitCode !== null || child.signalCode !== null) {
          stopped = true
          resolve()
          return
        }
        stopped = true
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {}
        }, 3000)
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          child.kill("SIGTERM")
        } catch {
          clearTimeout(timer)
          resolve()
        }
      }),
  }
}
