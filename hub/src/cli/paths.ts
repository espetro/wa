// Where the hub socket, the state dir and the token files live.
// Pure path arithmetic plus the few env reads the client needs.

import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

/** The POSIX uid, or 0 where the platform has none. */
export function uid(): number {
  const fn = process.getuid
  return typeof fn === "function" ? fn() : 0
}

/** `$XDG_STATE_HOME/wa`, else `~/.local/state/wa`. */
export function stateDir(): string {
  const xdg = process.env.XDG_STATE_HOME
  if (xdg) return join(xdg, "wa")
  return join(homedir(), ".local", "state", "wa")
}

/** `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock`. */
export function socketPath(): string {
  const override = process.env.WA_SOCKET
  if (override) return override
  const runtime = process.env.XDG_RUNTIME_DIR
  if (runtime) return join(runtime, "wa", "hub.sock")
  return join(tmpdir(), `wa-${uid()}`, "hub.sock")
}

/** The token file of a profile: `$XDG_STATE_HOME/wa/<profile>.token`. */
export function tokenPath(profile: string): string {
  return join(stateDir(), `${profile}.token`)
}

/** The default profile: the human one, which may send. */
export const DEFAULT_PROFILE = "human"
