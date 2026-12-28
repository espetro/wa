// Key bindings: vim-ish defaults, overridable from $XDG_CONFIG_HOME/wa/config.json.
//
// The config's `keys` map uses nchat's action names where an equivalent exists
// (archive_chat, delete_msg, next_chat, prev_chat, auto_compose, toggle_help...),
// so `wa import nchat` writes the same file this reads.
//
// Matching is done here rather than with tui's keymap because tui lowercases
// shortcuts, which would make `G` and `g` the same key.

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Key } from "tui"
import type { WaConfig } from "../config.ts"

export interface ActionSpec {
  /** nchat's name for the action, when one exists. */
  nchat: string
  /** The vim-ish default keys, before any config overrides. */
  keys: readonly string[]
  description: string
  scope: "normal" | "insert"
}

export const ACTIONS = {
  quit: { nchat: "quit", keys: ["q", "ctrl+q"], description: "quit", scope: "normal" },
  down: { nchat: "down", keys: ["j", "down"], description: "down", scope: "normal" },
  up: { nchat: "up", keys: ["k", "up"], description: "up", scope: "normal" },
  top: { nchat: "home", keys: ["g", "home"], description: "top", scope: "normal" },
  bottom: { nchat: "end", keys: ["G", "end"], description: "bottom", scope: "normal" },
  next_pane: { nchat: "next_pane", keys: ["tab"], description: "next pane", scope: "normal" },
  prev_pane: { nchat: "prev_pane", keys: ["shift+tab"], description: "previous pane", scope: "normal" },
  next_chat: { nchat: "next_chat", keys: ["ctrl+n"], description: "next chat", scope: "normal" },
  prev_chat: { nchat: "prev_chat", keys: ["ctrl+p"], description: "prev chat", scope: "normal" },
  open: { nchat: "select_chat", keys: ["enter"], description: "open chat", scope: "normal" },
  next_unread: { nchat: "unread_chat", keys: ["J"], description: "next unread", scope: "normal" },
  mark_read: { nchat: "mark_read", keys: ["e"], description: "mark read", scope: "normal" },
  mark_unread: { nchat: "mark_unread", keys: [], description: "mark as unread", scope: "normal" },
  archive_chat: { nchat: "archive_chat", keys: ["A"], description: "archive", scope: "normal" },
  toggle_archived: { nchat: "toggle_archived", keys: ["a"], description: "active / archived chats", scope: "normal" },
  command_center: { nchat: "command_palette", keys: ["ctrl+k"], description: "the command center", scope: "normal" },
  toggle_layout: { nchat: "toggle_layout", keys: [], description: "toggle layout (flat/grouped)", scope: "normal" },
  // Transcript selection: shift+up/down extend a range from the cursor; v does the same with plain
  // j/k for terminals that cannot send shift+arrow; space marks one message; c copies.
  extend_down: { nchat: "extend_down", keys: ["shift+down"], description: "extend selection down", scope: "normal" },
  extend_up: { nchat: "extend_up", keys: ["shift+up"], description: "extend selection up", scope: "normal" },
  select_mode: { nchat: "select_mode", keys: ["v"], description: "visual mode: j/k extend the selection", scope: "normal" },
  mark_msg: { nchat: "mark_msg", keys: ["space"], description: "mark message", scope: "normal" },
  copy_msgs: { nchat: "copy_msgs", keys: ["c", "y"], description: "copy selection or current message", scope: "normal" },
  copy_name: { nchat: "copy_name", keys: ["Y"], description: "copy chat name", scope: "normal" },
  auth: { nchat: "auth", keys: ["L"], description: "log in / log out (link WhatsApp)", scope: "normal" },
  health: { nchat: "health", keys: ["H"], description: "client health and diagnostics", scope: "normal" },
  accounts: { nchat: "accounts", keys: ["ctrl+a", "@"], description: "the accounts and the one you act as", scope: "normal" },
  directory: { nchat: "directory", keys: ["ctrl+d"], description: "the directory: contacts, groups, communities", scope: "normal" },
  directory_tab: { nchat: "directory_tab", keys: ["ctrl+t"], description: "next directory tab", scope: "normal" },
  delete_msg: { nchat: "delete_msg", keys: ["d"], description: "delete msg", scope: "normal" },
  auto_compose: { nchat: "auto_compose", keys: ["i"], description: "compose", scope: "normal" },
  discard_draft: { nchat: "discard_draft", keys: ["x", "ctrl+x"], description: "discard draft", scope: "normal" },
  find: { nchat: "find", keys: ["/"], description: "filter", scope: "normal" },
  toggle_help: { nchat: "toggle_help", keys: ["?", "ctrl+g", "f1"], description: "help", scope: "normal" },
  next_page: { nchat: "next_page", keys: ["pagedown", "ctrl+f"], description: "page down", scope: "normal" },
  prev_page: { nchat: "prev_page", keys: ["pageup", "ctrl+b"], description: "page up", scope: "normal" },
  cancel: { nchat: "cancel", keys: ["escape"], description: "back one level", scope: "normal" },
  // Composer scope. The Textarea component owns Enter (send) and Shift+Enter, Alt+Enter and
  // Ctrl+J (newline) itself, so those defaults are display-only; a remapped send_msg key and
  // leave_insert reach the app because the Textarea does not take them.
  send_msg: { nchat: "send_msg", keys: ["enter"], description: "send", scope: "insert" },
  linebreak: { nchat: "linebreak", keys: ["shift+enter", "alt+enter", "ctrl+j"], description: "newline (fixed by Textarea)", scope: "insert" },
  leave_insert: { nchat: "leave_insert", keys: ["escape"], description: "back to transcript", scope: "insert" },
} as const satisfies Record<string, ActionSpec>

export type ActionId = keyof typeof ACTIONS

export type KeyConfig = WaConfig

/** Where the TUI reads its key overrides: `$XDG_CONFIG_HOME/wa/config.json`. */
export function configPath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "wa", "config.json")
}

/** Reads the key overrides; a missing or unreadable file means the defaults. */
export function loadKeyConfig(path: string = configPath()): KeyConfig {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (parsed && typeof parsed === "object") return parsed as KeyConfig
  } catch {
    // Missing or malformed config: keep the defaults.
  }
  return {}
}

/** A config key may name an action by its own id or by nchat's action name. */
export function actionForConfigName(name: string): ActionId | null {
  for (const id of Object.keys(ACTIONS) as ActionId[]) {
    const spec = ACTIONS[id]
    if (id === name || spec.nchat === name) return id
  }
  return null
}

/** Normalizes a shortcut written in config (`ctrl+k`, `KEY_CTRLK`, `\33\141`) to tui's form. */
export function normalizeShortcut(raw: string): string | null {
  const value = raw.trim()
  if (value === "") return null
  const ctrlMatch = /^KEY_CTRL([A-Z])$/.exec(value)
  if (ctrlMatch && ctrlMatch[1]) return `ctrl+${ctrlMatch[1].toLowerCase()}`
  const altMatch = /^KEY_ALT([A-Z])$/.exec(value)
  if (altMatch && altMatch[1]) return `alt+${altMatch[1].toLowerCase()}`
  const named: Record<string, string> = {
    KEY_RETURN: "enter",
    KEY_ENTER: "enter",
    KEY_ESCAPE: "escape",
    KEY_ESC: "escape",
    KEY_TAB: "tab",
    KEY_BTAB: "shift+tab",
    KEY_UP: "up",
    KEY_DOWN: "down",
    KEY_LEFT: "left",
    KEY_RIGHT: "right",
    KEY_PPAGE: "pageup",
    KEY_NPAGE: "pagedown",
    KEY_HOME: "home",
    KEY_END: "end",
    KEY_BACKSPACE: "backspace",
    KEY_DC: "delete",
    KEY_SPACE: "space",
  }
  const known = named[value]
  if (known) return known
  const octal = /^\\33\\([0-7]{3})$/.exec(value)
  if (octal && octal[1]) {
    const code = Number.parseInt(octal[1], 8)
    if (code === 13) return "enter"
    if (code === 9) return "tab"
    if (code === 27) return "escape"
    if (code === 32) return "space"
    if (code >= 97 && code <= 122) return String.fromCharCode(code)
    if (code >= 65 && code <= 90) return String.fromCharCode(code)
    return null
  }
  return value
}

export interface Keymap {
  /** The keys of every action, after the config's overrides. */
  bindings: Record<ActionId, string[]>
  /** The action a key runs in a scope, or null. */
  action(key: Key, scope: "normal" | "insert"): ActionId | null
  /** Every action and its keys, for the help overlay. */
  help(): { action: ActionId; keys: string[]; description: string; scope: string }[]
}

/** Builds the keymap from the config's `keys` overrides. */
export function buildKeymap(config: KeyConfig = {}): Keymap {
  const overrides = new Map<ActionId, string[]>()
  if (config.keys && typeof config.keys === "object") {
    for (const [name, value] of Object.entries(config.keys)) {
      const id = actionForConfigName(name)
      if (!id) continue
      const list: unknown[] = Array.isArray(value) ? value : [value]
      const keys: string[] = []
      for (const item of list) {
        if (typeof item !== "string") continue
        const normalized = normalizeShortcut(item)
        if (normalized) keys.push(normalized)
      }
      if (keys.length > 0) overrides.set(id, keys)
    }
  }
  const bindings = {} as Record<ActionId, string[]>
  for (const id of Object.keys(ACTIONS) as ActionId[]) {
    const spec = ACTIONS[id]
    const keys = overrides.get(id) ?? spec.keys
    const copy: string[] = []
    for (const key of keys) copy.push(key)
    bindings[id] = copy
  }
  return {
    bindings,
    action(key: Key, scope: "normal" | "insert"): ActionId | null {
      for (const id of Object.keys(ACTIONS) as ActionId[]) {
        if (ACTIONS[id].scope !== scope) continue
        for (const shortcut of bindings[id]) {
          if (matchesShortcut(key, shortcut)) return id
        }
      }
      return null
    },
    help() {
      const out: { action: ActionId; keys: string[]; description: string; scope: string }[] = []
      for (const id of Object.keys(ACTIONS) as ActionId[]) {
        const spec = ACTIONS[id]
        out.push({ action: id, keys: bindings[id], description: spec.description, scope: spec.scope })
      }
      return out
    },
  }
}

/**
 * Whether a key types a character: a printable char with no ctrl or alt held. Where text is being
 * typed (the composer, the filter) such a key is text, never a command.
 */
export function typesText(key: Key): boolean {
  return key.name === "char" && !key.ctrl && !key.alt
}

const NAV_KEYS = new Set(["up", "down", "left", "right", "home", "end", "pageup", "pagedown"])

/**
 * Whether a key is a shortcut.
 *
 * A letter matches the text exactly, so `G` and `g` stay apart. A shortcut
 * with modifiers wants exactly those modifiers; one without only insists that
 * ctrl and alt are off, so a shifted letter still reaches a capital shortcut.
 */
export function matchesShortcut(key: Key, shortcut: string): boolean {
  const parts = shortcut.split("+")
  const base = parts[parts.length - 1] ?? ""
  const wantCtrl = parts.includes("ctrl")
  const wantAlt = parts.includes("alt")
  const wantShift = parts.includes("shift")
  if (wantCtrl !== key.ctrl) return false
  if (wantAlt !== key.alt) return false
  if (wantShift && !key.shift) return false
  if (base === "space") return key.name === "char" && key.text === " "
  if (base === "enter") {
    if (key.name === "enter") return true
    // Alt+Enter arrives as a "newline" key with alt held.
    if (key.name === "newline" && key.alt) return true
    return false
  }
  if (base === "newline") return key.name === "newline"
  if (base === "escape") return key.name === "escape"
  if (base === "tab") return key.name === "tab"
  if (base === "backspace") return key.name === "backspace"
  if (base === "delete") return key.name === "delete"
  // A plain arrow or page key is not its shifted twin: Shift+Up is "extend", not "up".
  if (NAV_KEYS.has(base)) return key.name === base && key.shift === wantShift
  if (/^f([1-9]|1[0-2])$/.test(base)) return key.name === base
  if (base.length === 1) {
    if (key.name !== "char") return false
    if (key.ctrl || key.alt) return key.base === base.toLowerCase()
    return key.text === base
  }
  return false
}
