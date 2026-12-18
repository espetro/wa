// Onboarding state: $XDG_STATE_HOME/wa/onboard.json plus the session.db
// location and post-link backups. The device identity is pinned on first
// write and never rewritten (ARCHITECTURE.md: "a stable per-install identity,
// never regenerated on reconnect").

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, copyFileSync, rmSync } from "node:fs"
import { chmodSecure } from "../platform.ts"
import { platform } from "node:os"
import { join } from "node:path"
import { joinFor, pathContext, stateDir, type PathContext } from "../cli/paths.ts"

export interface PairIdentity {
  os: string
  browser: string
  platformType: string
}

export interface OnboardState {
  linkedAt: string // ISO 8601
  identity: PairIdentity
  version: string
}

export function onboardPath(stateDir: string): string {
  return join(stateDir, "onboard.json")
}

export function loadOnboard(stateDir: string): OnboardState | null {
  try {
    const raw = JSON.parse(readFileSync(onboardPath(stateDir), "utf8")) as Partial<OnboardState>
    if (typeof raw.linkedAt !== "string" || !raw.identity || typeof raw.identity !== "object") return null
    return {
      linkedAt: raw.linkedAt,
      identity: {
        os: String(raw.identity.os ?? ""),
        browser: String(raw.identity.browser ?? ""),
        platformType: String(raw.identity.platformType ?? ""),
      },
      version: typeof raw.version === "string" ? raw.version : "",
    }
  } catch {
    return null
  }
}

/** What the pair tool presents when it does not report its own identity. */
export function defaultIdentity(): PairIdentity {
  const osName = platform()
  const os = osName === "darwin" ? "Mac OS" : osName === "win32" ? "Windows" : "Linux"
  return { os, browser: "Chrome", platformType: "CHROME" }
}

/**
 * Record a successful link. The identity is pinned: an existing onboard.json
 * keeps its identity forever; linkedAt and version refresh on each successful
 * (re)pair so warmup restarts after a real re-link.
 */
export function recordOnboard(
  stateDir: string,
  identity: PairIdentity,
  version: string,
  now: Date = new Date(),
): OnboardState {
  const prev = loadOnboard(stateDir)
  const state: OnboardState = {
    linkedAt: now.toISOString(),
    identity: prev?.identity ?? identity,
    version,
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  writeFileSync(onboardPath(stateDir), JSON.stringify(state, null, 2) + "\n")
  try {
    chmodSecure(onboardPath(stateDir), 0o600)
  } catch {
    // best effort
  }
  return state
}

/**
 * The whatsmeow session store. wa owns its session under its own state dir:
 * `~/Library/Application Support/wa/session.db` on macOS, else
 * `$XDG_STATE_HOME/wa/session.db` (default `~/.local/state/wa/session.db`).
 * `WA_SESSION_DB` overrides for tests and nonstandard installs.
 *
 * whatsapp-tui's old path is never read automatically; `wa migrate` copies it
 * explicitly when asked.
 */
export function sessionDbPath(ctx: PathContext = pathContext()): string {
  const override = ctx.env.WA_SESSION_DB
  if (override) return override
  if (ctx.platform === "darwin") {
    return join(ctx.home, "Library", "Application Support", "wa", "session.db")
  }
  return joinFor(ctx, stateDir(ctx), "session.db")
}

/** Where whatsapp-tui kept its session.db (read only by explicit `wa migrate`). */
export function legacySessionDbPath(ctx: PathContext = pathContext()): string {
  if (ctx.platform === "darwin") {
    return join(ctx.home, "Library", "Application Support", "whatsapp-tui", "session.db")
  }
  if (ctx.platform === "win32") {
    const roaming = ctx.env.APPDATA || join(ctx.home, "AppData", "Roaming")
    return joinFor(ctx, roaming, "whatsapp-tui", "session.db")
  }
  const base = ctx.env.XDG_CONFIG_HOME || join(ctx.home, ".config")
  return join(base, "whatsapp-tui", "session.db")
}

export function sessionExists(path: string = sessionDbPath()): boolean {
  try {
    return statSync(path).size > 0
  } catch {
    return false
  }
}

export function backupsDir(stateDir: string): string {
  return join(stateDir, "backups")
}

function backupStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0")
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
  )
}

/**
 * Copy session.db into <stateDir>/backups keeping the newest `keep` copies.
 * Returns the backup path, or null when there is no session to back up.
 */
export function backupSessionDb(stateDir: string, src: string = sessionDbPath(), keep = 3, now: Date = new Date()): string | null {
  if (!existsSync(src)) return null
  const dir = backupsDir(stateDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let dest = join(dir, `session-${backupStamp(now)}.db`)
  for (let i = 2; existsSync(dest); i++) {
    dest = join(dir, `session-${backupStamp(now)}-${i}.db`)
  }
  copyFileSync(src, dest)
  try {
    chmodSecure(dest, 0o600)
  } catch {
    // best effort
  }
  // Names embed the timestamp, so lexical order is chronological and stable
  // even when several backups share an mtime.
  const all = readdirSync(dir)
    .filter((f) => f.startsWith("session-") && f.endsWith(".db"))
    .sort()
    .reverse()
  for (const old of all.slice(keep)) {
    rmSync(join(dir, old), { force: true })
  }
  return dest
}
