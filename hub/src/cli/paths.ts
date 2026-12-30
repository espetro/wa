// Where the published endpoints, the state dir and the token files live.
// Pure path arithmetic plus the few env reads the client needs.
//
// There is no socket path any more: every platform speaks loopback TCP and
// finds its peer in a published endpoint file.
//
// The platform and the environment are explicit inputs. Windows has its own
// directory layout, and the tests state the platform and the environment they
// want instead of reading the host they happen to run on.

import { homedir, tmpdir } from "node:os"
import { join, win32 } from "node:path"

/** The platform facts the path layer branches on. */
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
export function stateDir(ctx: PathContext = pathContext()): string {
  if (isWindows(ctx)) {
    const local = ctx.env.LOCALAPPDATA
    if (local) return joinFor(ctx, local, "wa")
    return joinFor(ctx, ctx.home, "AppData", "Local", "wa")
  }
  const xdg = ctx.env.XDG_STATE_HOME
  if (xdg) return joinFor(ctx, xdg, "wa")
  return joinFor(ctx, ctx.home, ".local", "state", "wa")
}

/**
 * The per-machine cache dir: `%LOCALAPPDATA%\wa\cache` on Windows,
 * `~/Library/Caches/wa` on macOS, `$XDG_CACHE_HOME/wa` on other unix, else
 * `~/.cache/wa`. `$XDG_CACHE_HOME` wins on every unix platform when set.
 *
 * It holds data that is shared by every wa profile on the machine and safe
 * to rebuild — today that is the extracted sidecar binary. It is not state:
 * nothing here may be the only copy of anything.
 */
export function cacheDir(ctx: PathContext = pathContext()): string {
  if (isWindows(ctx)) {
    const local = ctx.env.LOCALAPPDATA
    const base = local ?? joinFor(ctx, ctx.home, "AppData", "Local")
    return joinFor(ctx, base, "wa", "cache")
  }
  const xdg = ctx.env.XDG_CACHE_HOME
  if (xdg) return joinFor(ctx, xdg, "wa")
  if (ctx.platform === "darwin") return joinFor(ctx, ctx.home, "Library", "Caches", "wa")
  return joinFor(ctx, ctx.home, ".cache", "wa")
}

/** `%APPDATA%\wa` on Windows, else `$XDG_CONFIG_HOME/wa`, else `~/.config/wa`. */
export function configDir(ctx: PathContext = pathContext()): string {
  if (isWindows(ctx)) {
    const roaming = ctx.env.APPDATA
    if (roaming) return joinFor(ctx, roaming, "wa")
    return joinFor(ctx, ctx.home, "AppData", "Roaming", "wa")
  }
  const xdg = ctx.env.XDG_CONFIG_HOME
  if (xdg) return joinFor(ctx, xdg, "wa")
  return joinFor(ctx, ctx.home, ".config", "wa")
}

/** The profiles file: `$XDG_CONFIG_HOME/wa/profiles.json`, else `%APPDATA%\wa\profiles.json`. */
export function profilesPath(ctx: PathContext = pathContext()): string {
  return joinFor(ctx, configDir(ctx), "profiles.json")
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
  return joinFor(ctx, stateDir(ctx), "hub.addr")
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
  return joinFor(ctx, stateDir(ctx), "sidecar.addr")
}

/** The first of the values that is set and not empty. */
function firstSet(...values: (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value && value.length > 0) return value
  }
  return undefined
}

/**
 * The hub's published endpoint file.
 *
 * @deprecated The name is left over from the unix socket days. Use
 *   `hubAddrPath()`: this returns the endpoint file, not a socket.
 */
export function socketPath(ctx: PathContext = pathContext()): string {
  return hubAddrPath(ctx)
}

/** The token file of a profile: `$XDG_STATE_HOME/wa/<profile>.token`. */
export function tokenPath(profile: string, ctx: PathContext = pathContext()): string {
  return joinFor(ctx, stateDir(ctx), `${profile}.token`)
}

/** The default profile: the human one, which may send. */
export const DEFAULT_PROFILE = "human"
