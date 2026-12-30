// The interaction mode: how much a client may do.
//
// The mode is a configuration value, not a code path. `wa` reads it from
// `$XDG_CONFIG_HOME/wa/config.json` (the same file the key overrides live in)
// and from the environment, and every surface acts on the mode it resolves.
// The default is `r`: read-only, the safe mode.
//
// Three levels of granularity, from coarsest to finest:
//
//   - The device mode (`r` or `rw`): what the linked WhatsApp device is
//     allowed to do. It decides whether the sidecar may send at all.
//   - The surface mode: what one interface may do. The TUI can be `rw` while
//     the CLI is `r`, because they are different interfaces used by
//     different people: the TUI is the person at the keyboard, the CLI is
//     often a script or an agent.
//   - The account mode: what one identity may do. An agent account is `r`
//     always, whatever the surface says.
//
// The rule that resolves them: the effective mode of a client is the
// *narrowest* of the device mode, the surface mode and the account mode.
// `r` at any level means the client may not send.
//
// An `r` client may still write. It may draft, and it may queue a message
// for later, and the queue is durable: a person opening the TUI later finds
// the message waiting and sends it. That is the same shape as an email
// outbox, and it is what lets the CLI be read-only without losing work.
//
// The environment overrides the file, so a one-off run can be quiet:
// `WA_MODE=r wa send ...` queues instead of sending.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** What a client may do. */
export type InteractionMode = "r" | "rw"

/** The modes, in the order they widen. */
export const INTERACTION_MODES: readonly InteractionMode[] = ["r", "rw"]

/** The mode everything falls back to. */
export const DEFAULT_MODE: InteractionMode = "r"

/** Whether the mode allows sending. */
export function modeMaySend(mode: InteractionMode): boolean {
  return mode === "rw"
}

/** Whether the mode allows writing (drafting and queueing). */
export function modeMayWrite(mode: InteractionMode): boolean {
  return true
}

/**
 * The narrower of two modes.
 *
 * `r` is narrower than `rw`, so the narrowest of a set is `r` when any one
 * of them is `r`.
 */
export function narrowMode(a: InteractionMode, b: InteractionMode): InteractionMode {
  return a === "r" || b === "r" ? "r" : "rw"
}

/** The narrowest of a list of modes, or the default when the list is empty. */
export function narrowestMode(modes: readonly InteractionMode[]): InteractionMode {
  return modes.reduce<InteractionMode>((acc, mode) => narrowMode(acc, mode), "rw")
}

/** Parses a mode, or null when the string names no mode. */
export function parseMode(value: unknown): InteractionMode | null {
  if (typeof value !== "string") return null
  const v = value.trim().toLowerCase()
  if (v === "r" || v === "read" || v === "readonly" || v === "read-only") return "r"
  if (v === "rw" || v === "read-write" || v === "readwrite") return "rw"
  return null
}

/** The surfaces a mode can be set for. */
export const MODE_SURFACES = ["device", "tui", "cli", "mcp"] as const

/** One of the surfaces. */
export type ModeSurface = (typeof MODE_SURFACES)[number]

/**
 * The mode configuration, as it appears in the config file.
 *
 * ```json
 * {
 *   "mode": {
 *     "device": "rw",
 *     "tui": "rw",
 *     "cli": "r",
 *     "mcp": "r"
 *   }
 * }
 * ```
 *
 * A surface that is not named inherits the device mode. The device mode is
 * `r` unless it is named.
 */
export interface ModeConfig {
  device?: InteractionMode
  tui?: InteractionMode
  cli?: InteractionMode
  mcp?: InteractionMode
}

/** The whole config file shape, as far as the mode is concerned. */
export interface WaConfig {
  mode?: ModeConfig
  keys?: Record<string, unknown>
  list?: ChatListConfig
  /** Chrome language (en, es, …). Wins over the locale env vars; `--locale` wins over this. */
  locale?: string
}

/** The chat list layout configuration. */
export interface ChatListConfig {
  layout?: "flat" | "grouped"
  pinnedMax?: number
  collapsed?: string[]
  /** Whether an unread chat's `[n]` count shows at the right edge. Default true. */
  unreadCount?: boolean
}

/** The resolved modes, one per surface. */
export interface ResolvedModes {
  /** What the linked device may do. The sidecar reads this. */
  device: InteractionMode
  /** What the TUI may do. */
  tui: InteractionMode
  /** What the CLI may do. */
  cli: InteractionMode
  /** What the MCP server may do. */
  mcp: InteractionMode
}

/**
 * The modes resolved from the config file and the environment.
 *
 * The environment wins over the file, per surface: `WA_MODE` sets every
 * surface, `WA_MODE_TUI` sets the TUI, `WA_MODE_CLI` the CLI, `WA_MODE_MCP`
 * the MCP server and `WA_MODE_DEVICE` the device. A surface that nothing
 * names inherits the device mode, and the device mode falls back to `r`.
 */
export function resolveModes(
  config: WaConfig = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedModes {
  const file = config.mode ?? {}
  const device = parseMode(env.WA_MODE_DEVICE) ?? parseMode(env.WA_MODE) ?? file.device ?? DEFAULT_MODE
  const tui = parseMode(env.WA_MODE_TUI) ?? parseMode(env.WA_MODE) ?? file.tui ?? device
  const cli = parseMode(env.WA_MODE_CLI) ?? parseMode(env.WA_MODE) ?? file.cli ?? device
  const mcp = parseMode(env.WA_MODE_MCP) ?? parseMode(env.WA_MODE) ?? file.mcp ?? device
  return { device, tui, cli, mcp }
}

/** The mode of one surface. */
export function modeFor(resolved: ResolvedModes, surface: ModeSurface): InteractionMode {
  return resolved[surface]
}

/**
 * The mode a client acts as.
 *
 * The account narrows it: an agent account is `r` whatever the surface says,
 * because the send path is the human's. The device narrows it too: a device
 * that is not allowed to send cannot send through any surface.
 */
export function effectiveMode(
  resolved: ResolvedModes,
  surface: ModeSurface,
  accountIsHuman: boolean,
): InteractionMode {
  const modes: InteractionMode[] = [resolved.device, modeFor(resolved, surface)]
  if (!accountIsHuman) modes.push("r")
  return narrowestMode(modes)
}

/**
 * Reads the mode of one surface from the config file and the environment.
 *
 * The file is `$XDG_CONFIG_HOME/wa/config.json` (the same file the key
 * overrides live in). A missing or malformed file means the default.
 */
export function readMode(
  surface: ModeSurface,
  env: Record<string, string | undefined> = process.env,
): InteractionMode {
  const config = readConfigFile(env)
  return resolveModes(config, env)[surface]
}

/** Reads the config file. A missing or malformed file means no config. */
export function readConfigFile(
  env: Record<string, string | undefined> = process.env,
): WaConfig {
  try {
    const path = configFilePath(env)
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as WaConfig
    }
  } catch {
    // Missing or malformed config: keep the defaults.
  }
  return {}
}

/** The path to the config file: `$XDG_CONFIG_HOME/wa/config.json`. */
export function configFilePath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "wa", "config.json")
}
