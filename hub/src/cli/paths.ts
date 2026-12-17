// Where the hub socket, the state dir and the token files live.
// Pure path arithmetic plus the few env reads the client needs.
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

/** The POSIX uid, or 0 where the platform has none. */
export function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0
}

/**
 * The per-user name Windows uses for its per-user directories.
 *
 * Windows has no uid, so the name is what tells two accounts apart.
 */
export function userName(ctx: PathContext = pathContext()): string {
  const name = ctx.env.USERNAME ?? ctx.env.USER
  const trimmed = name ? name.trim() : ""
  return trimmed.length > 0 ? trimmed : "user"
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
 * `$XDG_RUNTIME_DIR/wa`, else `$TMPDIR/wa-<uid>`.
 *
 * On Windows there is no uid: `process.getuid` is missing and Go's
 * `os.Getuid` returns -1, so every account would share one `wa-0` or
 * `wa--1` directory. The user name is what tells them apart.
 */
export function runtimeDir(ctx: PathContext = pathContext()): string {
  if (isWindows(ctx)) {
    return joinFor(ctx, stateDir(ctx), "runtime", userName(ctx))
  }
  const runtime = ctx.env.XDG_RUNTIME_DIR
  if (runtime) return joinFor(ctx, runtime, "wa")
  return joinFor(ctx, ctx.tmp, `wa-${uid()}`)
}

/** `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock`. */
export function socketPath(ctx: PathContext = pathContext()): string {
  const override = ctx.env.WA_SOCKET
  if (override) return override
  return defaultSocketPath(ctx)
}

/** The hub socket path without the `WA_SOCKET` override. */
export function defaultSocketPath(ctx: PathContext = pathContext()): string {
  return joinFor(ctx, runtimeDir(ctx), "hub.sock")
}

/** `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `$TMPDIR/wa-<uid>/sidecar.sock`. */
export function sidecarSocketPath(ctx: PathContext = pathContext()): string {
  const override = ctx.env.WA_SIDECAR_SOCKET
  if (override) return override
  return defaultSidecarSocketPath(ctx)
}

/** The sidecar socket path without the `WA_SIDECAR_SOCKET` override. */
export function defaultSidecarSocketPath(ctx: PathContext = pathContext()): string {
  return joinFor(ctx, runtimeDir(ctx), "sidecar.sock")
}

/** The token file of a profile: `$XDG_STATE_HOME/wa/<profile>.token`. */
export function tokenPath(profile: string, ctx: PathContext = pathContext()): string {
  return joinFor(ctx, stateDir(ctx), `${profile}.token`)
}

/** The default profile: the human one, which may send. */
export const DEFAULT_PROFILE = "human"
