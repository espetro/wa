// Where the hub socket, the state dir and the token files live.
// Pure path arithmetic plus the few env reads the client needs.

import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

/** The POSIX uid, or 0 where the platform has none. */
export function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0
}

/** `$XDG_STATE_HOME/wa`, else `~/.local/state/wa`. */
export function stateDir(): string {
  const xdg = process.env.XDG_STATE_HOME
  if (xdg) return join(xdg, "wa")
  return join(homedir(), ".local", "state", "wa")
}

/** `$XDG_RUNTIME_DIR/wa`, else `$TMPDIR/wa-<uid>`. */
export function runtimeDir(): string {
  const runtime = process.env.XDG_RUNTIME_DIR
  if (runtime) return join(runtime, "wa")
  return join(tmpdir(), `wa-${uid()}`)
}

/** `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock`. */
export function socketPath(): string {
  const override = process.env.WA_SOCKET
  if (override) return override
  return join(runtimeDir(), "hub.sock")
}

/** `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `$TMPDIR/wa-<uid>/sidecar.sock`. */
export function sidecarSocketPath(): string {
  const override = process.env.WA_SIDECAR_SOCKET
  if (override) return override
  return join(runtimeDir(), "sidecar.sock")
}

/** The token file of a profile: `$XDG_STATE_HOME/wa/<profile>.token`. */
export function tokenPath(profile: string): string {
  return join(stateDir(), `${profile}.token`)
}

/** The default profile: the human one, which may send. */
export const DEFAULT_PROFILE = "human"
