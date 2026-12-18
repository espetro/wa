// Where the hub socket, the state dir and the token files live.
// Pure path arithmetic plus the few env reads the client needs.

import { homedir, tmpdir } from "node:os"
import { join, win32 } from "node:path"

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

/**
 * The platform facts the path layer branches on.
 *
 * The platform and the environment are explicit inputs, so the Windows
 * mapping is the same on every host: a test states the platform and the
 * environment it wants and gets the paths that platform would produce.
 */
export interface PathContext {
  /** `process.platform` on the host, or the platform a test states. */
  platform: string
  /** The environment to read. */
  env: Record<string, string | undefined>
  /** The user's home directory. */
  home: string
  /** The system temporary directory. */
  tmp: string
}

/** The context of the running host. */
export function pathContext(overrides: Partial<PathContext> = {}): PathContext {
  return {
    platform: overrides.platform ?? process.platform,
    env: overrides.env ?? process.env,
    home: overrides.home ?? homedir(),
    tmp: overrides.tmp ?? tmpdir(),
  }
}

function isWindows(ctx: PathContext): boolean {
  return ctx.platform === "win32"
}

/**
 * Join path segments the way the target platform does.
 *
 * A Windows path is joined with the Windows separator even when the test
 * runs on a unix host, so the Windows mapping is the same string everywhere.
 */
export function joinFor(ctx: PathContext, ...parts: string[]): string {
  return (isWindows(ctx) ? win32.join : join)(...parts)
}

/** `%LOCALAPPDATA%\wa` on Windows, else `$XDG_STATE_HOME/wa`, else `~/.local/state/wa`. */
export function stateDirFor(ctx: PathContext = pathContext()): string {
  if (isWindows(ctx)) {
    const local = ctx.env.LOCALAPPDATA
    if (local) return joinFor(ctx, local, "wa")
    return joinFor(ctx, ctx.home, "AppData", "Local", "wa")
  }
  const xdg = ctx.env.XDG_STATE_HOME
  if (xdg) return joinFor(ctx, xdg, "wa")
  return joinFor(ctx, ctx.home, ".local", "state", "wa")
}

/** The first of the values that is set and not empty. */
function firstSet(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value && value.length > 0) return value
  }
  return undefined
}

/**
 * The hub's published endpoint file: `$WA_HUB_ADDR`, else `<stateDir>/hub.addr`.
 *
 * The file holds the loopback host, the port and the transport token. It is
 * the only source of truth for where the hub listens.
 *
 * `$WA_SOCKET` is still read as a legacy alias: the release scripts and the
 * installers set it, and they cannot be changed from here. It names the
 * endpoint file, not a socket: the value is a path to a file the daemon
 * writes the port and the token in.
 */
export function hubAddrPath(ctx: PathContext = pathContext()): string {
  const override = firstSet(ctx.env.WA_HUB_ADDR, ctx.env.WA_SOCKET)
  if (override) return override
  return joinFor(ctx, stateDirFor(ctx), "hub.addr")
}

/**
 * The sidecar's published endpoint file: `$WA_SIDECAR_ADDR`, else `<stateDir>/sidecar.addr`.
 *
 * The shape is the hub's shape: the same host, port and transport token.
 * `$WA_SIDECAR_SOCKET` is read as a legacy alias, for the same reason.
 */
export function sidecarAddrPath(ctx: PathContext = pathContext()): string {
  const override = firstSet(ctx.env.WA_SIDECAR_ADDR, ctx.env.WA_SIDECAR_SOCKET)
  if (override) return override
  return joinFor(ctx, stateDirFor(ctx), "sidecar.addr")
}
