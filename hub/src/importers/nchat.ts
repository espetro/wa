// `wa import nchat`: adopt an nchat setup (key.conf, color.conf, app.conf)
// into $XDG_CONFIG_HOME/wa/config.json, and optionally adopt a WhatsApp
// session.db from an nchat profile.
//
// nchat config format (lib/ncutil/src/config.cpp): `name=value` lines,
// `#` comments, values trimmed, unknown params kept by us for reporting.
// key.conf values are either KEY_* names from src/uikeyconfig.cpp, a single
// printable char, `0x..` hex, `\NNN` octal byte escapes (ESC-prefixed = alt),
// or comma-separated lists of those sequences.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { chmodSecure } from "../platform.ts"
import { homedir, platform } from "node:os"
import { dirname, join } from "node:path"

const NCHAT_DIR = "nchat"
const WA_DIR = "wa"

// ---------------------------------------------------------------------------
// conf parsing
// ---------------------------------------------------------------------------

/** Parses `name=value` lines; returns every param (nchat drops unknowns, we keep them). */
export function parseConf(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq < 0) continue
    const name = line.slice(0, eq).trim()
    if (!name) continue
    out.set(name, line.slice(eq + 1).trim())
  }
  return out
}

function readConf(dir: string, name: string): Map<string, string> | null {
  const path = join(dir, name)
  if (!existsSync(path)) return null
  return parseConf(readFileSync(path, "utf8"))
}

// ---------------------------------------------------------------------------
// key.conf -> tui-sdk key specs ("ctrl+a", "alt+a", "down", "shift+tab", ...)
// ---------------------------------------------------------------------------

const ESC = 0x1b

interface KeyStroke {
  name: string // tui-sdk key name or literal char
  shift: boolean
  alt: boolean
  ctrl: boolean
}

function stroke(name: string, mods: { shift?: boolean; alt?: boolean; ctrl?: boolean } = {}): KeyStroke {
  return { name, shift: !!mods.shift, alt: !!mods.alt, ctrl: !!mods.ctrl }
}

function specOf(k: KeyStroke): string | null {
  // matchesShortcut splits on "+", so a literal "+" key cannot be expressed
  if (k.name === "+") return null
  const mods: string[] = []
  if (k.ctrl) mods.push("ctrl")
  if (k.alt) mods.push("alt")
  if (k.shift) mods.push("shift")
  mods.push(k.name)
  return mods.join("+")
}

const ARROW_FINALS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" }

const TILDE_KEYS: Record<string, string> = {
  "1": "home", "2": "insert", "3": "delete", "4": "end", "5": "pageup", "6": "pagedown",
  "7": "home", "8": "end",
  "11": "f1", "12": "f2", "13": "f3", "14": "f4", "15": "f5",
  "17": "f6", "18": "f7", "19": "f8", "20": "f9", "21": "f10", "23": "f11", "24": "f12",
}

const SS3_KEYS: Record<string, string> = {
  A: "up", B: "down", C: "right", D: "left", H: "home", F: "end",
  P: "f1", Q: "f2", R: "f3", S: "f4",
}

/** xterm/kitty modifier param -> flags. bits: 1 shift, 2 alt, 4 ctrl, 8 meta(iTerm2 opt). */
function modsFromParam(param: string): { shift: boolean; alt: boolean; ctrl: boolean } {
  const n = parseInt(param, 10)
  if (!Number.isFinite(n) || n < 2) return { shift: false, alt: false, ctrl: false }
  const bits = n - 1
  return { shift: (bits & 1) !== 0, alt: (bits & 2) !== 0 || (bits & 8) !== 0, ctrl: (bits & 4) !== 0 }
}

/** ESC + single byte = meta/alt + that key. */
function metaByte(b: number): KeyStroke | null {
  if (b === 0x7f || b === 0x08) return stroke("backspace", { alt: true })
  if (b === 0x09) return stroke("tab", { alt: true })
  if (b === 0x0d) return stroke("enter", { alt: true })
  if (b === 0x0a) return stroke("newline", { alt: true })
  if (b === 0x20) return stroke("space", { alt: true })
  if (b >= 0x21 && b <= 0x7e) return stroke(String.fromCharCode(b), { alt: true })
  if (b >= 1 && b <= 26) return stroke(String.fromCharCode(b + 96), { alt: true, ctrl: true })
  if (b === 0) return stroke("space", { alt: true, ctrl: true })
  return null
}

function parseCsi(bytes: number[]): KeyStroke | null {
  // bytes start after "ESC ["; collect params then one final byte
  let i = 0
  while (i < bytes.length && /[0-9;]/.test(String.fromCharCode(bytes[i]))) i++
  if (i >= bytes.length) return null
  const final = String.fromCharCode(bytes[i])
  const params = i > 0 ? String.fromCharCode(...bytes.slice(0, i)).split(";") : []
  const mods = params.length >= 2 ? modsFromParam(params[params.length - 1]) : { shift: false, alt: false, ctrl: false }

  if (final === "~") {
    const name = TILDE_KEYS[params[0] ?? ""]
    return name ? stroke(name, mods) : null
  }
  if (final === "Z") return stroke("tab", { shift: true })
  const name = ARROW_FINALS[final]
  return name ? stroke(name, mods) : null
}

function seqStroke(bytes: number[]): { stroke?: KeyStroke; reason?: string } {
  if (bytes.length === 0) return { reason: "empty key sequence" }
  if (bytes[0] !== ESC) return { reason: "sequence does not start with ESC" }
  if (bytes.length === 1) return { stroke: stroke("escape") }
  const second = bytes[1]
  // ESC ESC <seq>: iTerm2-style esc-prefixed key = alt + inner sequence
  if (second === ESC) {
    const inner = seqStroke(bytes.slice(1))
    if (inner.stroke) inner.stroke.alt = true
    return inner
  }
  if (second === 0x5b) {
    // "[" -> CSI
    const k = parseCsi(bytes.slice(2))
    return k ? { stroke: k } : { reason: `unsupported CSI sequence \\x1b[${String.fromCharCode(...bytes.slice(2))}` }
  }
  if (second === 0x4f) {
    // "O" -> SS3
    if (bytes.length < 3) return { reason: "truncated SS3 sequence" }
    const name = SS3_KEYS[String.fromCharCode(bytes[2])]
    return name ? { stroke: stroke(name) } : { reason: `unsupported SS3 sequence \\x1bO${String.fromCharCode(bytes[2])}` }
  }
  if (second === 0x50 || second === 0x58 || second === 0x5e || second === 0x5f) {
    return { reason: "OSC/DCS/APC sequence is not a key" }
  }
  const k = metaByte(second)
  if (!k) return { reason: `unsupported meta byte 0x${second.toString(16)}` }
  return { stroke: k }
}

/** Parses a decoded byte sequence (starting with ESC) into a tui-sdk key spec. */
export function parseKeySequence(bytes: number[]): { spec?: string; reason?: string } {
  const r = seqStroke(bytes)
  if (r.stroke) {
    const spec = specOf(r.stroke)
    return spec ? { spec } : { reason: "key cannot be expressed as a tui-sdk shortcut" }
  }
  return { reason: r.reason ?? "unparseable sequence" }
}

/** Decodes nchat `\NNN` octal escapes into bytes (StrUtil::StrFromOct equivalent). */
function decodeOctal(value: string): number[] | null {
  const parts = value.split("\\")
  const bytes: number[] = []
  for (const part of parts) {
    if (part === "") continue
    if (!/^[0-7]+$/.test(part)) return null
    const b = parseInt(part, 8)
    if (b > 0xff) return null
    bytes.push(b)
  }
  return bytes
}

/** nchat KEY_* names -> tui-sdk specs. */
const KEY_NAMES = new Map<string, string>()

function initKeyNames(): void {
  const put = (k: string, v: string) => KEY_NAMES.set(k, v)
  put("KEY_TAB", "tab")
  put("KEY_BTAB", "shift+tab")
  put("KEY_CTAB", "ctrl+tab")
  put("KEY_SPACE", "space")
  put("KEY_RETURN", "enter")
  put("KEY_ENTER", "enter")
  put("KEY_BACKSPACE", "backspace")
  put("KEY_ALT_BACKSPACE", "alt+backspace")
  put("KEY_DOWN", "down")
  put("KEY_UP", "up")
  put("KEY_LEFT", "left")
  put("KEY_RIGHT", "right")
  put("KEY_HOME", "home")
  put("KEY_END", "end")
  put("KEY_NPAGE", "pagedown")
  put("KEY_PPAGE", "pageup")
  put("KEY_DC", "delete")
  put("KEY_IC", "insert")
  put("KEY_SLEFT", "shift+left")
  put("KEY_SRIGHT", "shift+right")
  put("KEY_SHOME", "shift+home")
  for (let i = 1; i <= 12; i++) put(`KEY_F${i}`, `f${i}`)
  // ctrl keys: KEY_CTRL@ .. KEY_CTRL_
  put("KEY_CTRL@", "ctrl+space")
  for (let c = "a".charCodeAt(0); c <= "z".charCodeAt(0); c++) {
    put(`KEY_CTRL${String.fromCharCode(c).toUpperCase()}`, `ctrl+${String.fromCharCode(c)}`)
  }
  for (const ch of ["[", "\\", "]", "^", "_"]) put(`KEY_CTRL${ch}`, `ctrl+${ch}`)
}
initKeyNames()

const UNBINDABLE_KEYS = new Set(["KEY_NONE"])
const TERMINAL_EVENTS = new Set(["KEY_MOUSE", "KEY_RESIZE", "KEY_FOCUS_IN", "KEY_FOCUS_OUT"])

function reasonForKeyName(name: string): string {
  if (UNBINDABLE_KEYS.has(name)) return "KEY_NONE means the action is unbound in nchat"
  if (TERMINAL_EVENTS.has(name)) return "terminal event, not a bindable key"
  if (name === "KEY_DL" || name === "KEY_EIC") return "ncurses editing key with no tui-sdk equivalent"
  if (name.startsWith("KEY_F") && !KEY_NAMES.has(name)) return "function key outside F1-F12"
  return "no tui-sdk equivalent for this nchat key name"
}

function singleByteSpec(n: number): { spec?: string; reason?: string } {
  if (n === ESC) return { spec: "escape" }
  if (n === 0x7f || n === 0x08) return { spec: "backspace" }
  if (n === 0x09) return { spec: "tab" }
  if (n === 0x0d) return { spec: "enter" }
  if (n === 0x0a) return { spec: "newline" }
  if (n === 0x20) return { spec: "space" }
  if (n >= 0x21 && n <= 0x7e) {
    const ch = String.fromCharCode(n)
    if (ch === "+") return { reason: "literal '+' cannot be expressed as a tui-sdk shortcut" }
    return { spec: /[A-Z]/.test(ch) ? `shift+${ch.toLowerCase()}` : ch }
  }
  if (n >= 1 && n <= 26) return { spec: `ctrl+${String.fromCharCode(n + 96)}` }
  return { reason: `unsupported byte 0x${n.toString(16)}` }
}

/** Parses one nchat key.conf value into candidate tui-sdk specs. */
export function keySpecs(value: string): { specs: string[]; failures: { value: string; reason: string }[] } {
  const trimmed = value.trim()
  const specs: string[] = []
  const failures: { value: string; reason: string }[] = []

  // nchat SplitKeyList: a lone value is a single key; a comma list's elements
  // must be octal sequences (>=2 backslashes) or nchat ignores them.
  const parts = trimmed.split(",").map((s) => s.trim()).filter((s) => s !== "")
  const listMode = trimmed.length > 1 && parts.length > 1
  const items = listMode ? parts : [trimmed]

  const pushSpec = (s: string) => {
    if (!specs.includes(s)) specs.push(s)
  }

  for (const item of items) {
    if (item === "") continue
    let result: { spec?: string; reason?: string }

    if (listMode && !item.startsWith("\\")) {
      result = { reason: "nchat ignores non-sequence entries in key lists" }
    } else if (item.startsWith("\\")) {
      const backslashes = (item.match(/\\/g) ?? []).length
      if (backslashes >= 2) {
        const bytes = decodeOctal(item)
        result = bytes ? parseKeySequence(bytes) : { reason: "invalid octal escape" }
      } else {
        // single backslash: \NNN is one raw byte value
        const digits = item.slice(1)
        const n = /^[0-7]+$/.test(digits) ? parseInt(digits, 8) : NaN
        result = Number.isFinite(n) && n <= 0xff ? singleByteSpec(n) : { reason: "invalid octal byte" }
      }
    } else if (item.startsWith("0x")) {
      result = { reason: "raw hex key code has no tui-sdk equivalent" }
    } else if (KEY_NAMES.has(item)) {
      result = { spec: KEY_NAMES.get(item) }
    } else if (item.startsWith("KEY_")) {
      result = { reason: reasonForKeyName(item) }
    } else if (item.length === 1) {
      result = singleByteSpec(item.charCodeAt(0))
    } else {
      result = { reason: "unrecognized key value" }
    }

    if (result.spec) pushSpec(result.spec)
    else failures.push({ value: item, reason: result.reason ?? "unparseable" })
  }

  return { specs, failures }
}

export interface KeyImport {
  keys: Record<string, string | string[]>
  mapped: { action: string; value: string; specs: string[] }[]
  unmapped: { action: string; value: string; reason: string }[]
}

export function importKeys(conf: Map<string, string>): KeyImport {
  const keys: Record<string, string | string[]> = {}
  const mapped: KeyImport["mapped"] = []
  const unmapped: KeyImport["unmapped"] = []
  for (const [action, value] of conf) {
    const { specs, failures } = keySpecs(value)
    if (specs.length > 0) {
      keys[action] = specs.length === 1 ? specs[0] : specs
      mapped.push({ action, value, specs })
    } else {
      unmapped.push({ action, value, reason: failures.map((f) => f.reason).join("; ") || "no parseable binding" })
    }
    for (const f of failures) {
      if (specs.length > 0) unmapped.push({ action, value: f.value, reason: `skipped extra binding: ${f.reason}` })
    }
  }
  return { keys, mapped, unmapped }
}

// ---------------------------------------------------------------------------
// color.conf -> theme overrides (ANSI palette indexes only)
// ---------------------------------------------------------------------------

const ANSI_COLORS: Record<string, number> = {
  black: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6, white: 7,
  gray: 8, bright_black: 8,
  bright_red: 9, bright_green: 10, bright_yellow: 11, bright_blue: 12,
  bright_magenta: 13, bright_cyan: 14, bright_white: 15,
}

export interface ColorImport {
  theme: Record<string, number | string>
  mapped: { param: string; value: number | string }[]
  ignored: { param: string; value: string; reason: string }[]
}

export function importColors(conf: Map<string, string>): ColorImport {
  const theme: Record<string, number | string> = {}
  const mapped: ColorImport["mapped"] = []
  const ignored: ColorImport["ignored"] = []

  for (const [param, raw] of conf) {
    const value = raw.trim()
    if (value === "") continue // empty = terminal default, nothing to override
    if (param.endsWith("_attr") || param.endsWith("_attr_selected")) {
      theme[param] = value
      mapped.push({ param, value })
      continue
    }
    // color params end in _fg/_bg (e.g. list_color_unread_fg, history_text_sent_color_bg)
    if (!param.endsWith("_fg") && !param.endsWith("_bg")) {
      ignored.push({ param, value, reason: "not a color or attribute param" })
      continue
    }
    if (value === "usercolor") {
      ignored.push({ param, value, reason: "per-user palette color, not a fixed ANSI index" })
      continue
    }
    if (value.startsWith("0x")) {
      ignored.push({ param, value, reason: "hex color needs truecolor; wa theme uses ANSI palette indexes only" })
      continue
    }
    const named = ANSI_COLORS[value]
    if (named !== undefined) {
      theme[param] = named
      mapped.push({ param, value: named })
      continue
    }
    if (/^\d+$/.test(value)) {
      const n = parseInt(value, 10)
      if (n >= 0 && n <= 255) {
        theme[param] = n
        mapped.push({ param, value: n })
        continue
      }
    }
    ignored.push({ param, value, reason: "unsupported color value" })
  }
  return { theme, mapped, ignored }
}

// ---------------------------------------------------------------------------
// app.conf -> wa app options (subset) + ignored list
// ---------------------------------------------------------------------------

function boolVal(v: string): boolean | null {
  if (v === "1" || v === "true") return true
  if (v === "0" || v === "false") return false
  return null
}

export interface AppImport {
  app: Record<string, number | boolean | string>
  honored: { param: string; value: number | boolean | string }[]
  ignored: { param: string; value: string; reason: string }[]
}

const APP_IGNORE_REASONS: Record<string, string> = {
  assert_abort: "nchat debug option, no wa equivalent",
  attachment_send_type: "nchat send-type enum, no wa equivalent",
  cache_enabled: "nchat local cache, wa store differs",
  cache_read_only: "nchat local cache, wa store differs",
  clipboard_copy_command: "wa clipboard integration differs",
  clipboard_has_image_command: "wa clipboard integration differs",
  clipboard_paste_command: "wa clipboard integration differs",
  clipboard_paste_image_command: "wa clipboard integration differs",
  coredump_enabled: "nchat debug option, no wa equivalent",
  emoji_list_all: "no wa equivalent",
  logdump_enabled: "nchat debug option, no wa equivalent",
  mentions_quoted: "no wa equivalent yet",
  message_delete: "no wa equivalent yet",
  proxy_host: "wa has no proxy support",
  proxy_pass: "wa has no proxy support",
  proxy_port: "wa has no proxy support",
  proxy_user: "wa has no proxy support",
  qr_open_command: "wa pairing/onboarding not implemented",
  use_pairing_code: "wa pairing/onboarding not implemented",
  use_qr_terminal: "wa pairing/onboarding not implemented",
}

export function importApp(conf: Map<string, string>): AppImport {
  const app: Record<string, number | boolean | string> = {}
  const honored: AppImport["honored"] = []
  const ignored: AppImport["ignored"] = []

  for (const [param, raw] of conf) {
    const value = raw.trim()
    const honor = (v: number | boolean | string) => {
      app[param] = v
      honored.push({ param, value: v })
    }
    switch (param) {
      case "attachment_prefetch": {
        const n = parseInt(value, 10)
        if (Number.isInteger(n)) honor(n)
        else ignored.push({ param, value, reason: "not an integer" })
        break
      }
      case "downloads_dir": {
        if (value !== "") honor(value)
        else ignored.push({ param, value, reason: "empty (nchat default location)" })
        break
      }
      case "timestamp_iso":
      case "link_send_preview": {
        const b = boolVal(value)
        if (b !== null) honor(b)
        else ignored.push({ param, value, reason: "not a boolean" })
        break
      }
      default:
        ignored.push({ param, value, reason: APP_IGNORE_REASONS[param] ?? "unknown nchat option" })
    }
  }
  return { app, honored, ignored }
}

// ---------------------------------------------------------------------------
// session adoption
// ---------------------------------------------------------------------------

export interface SessionReport {
  whatsapp: { profile: string; source: string; action: string }[]
  unsupported: { profile: string; protocol: string; reason: string }[]
  adopted?: { profile: string; target: string }[]
  refused?: { profile: string; target: string; reason: string }[]
}

/** Lists nchat profiles and classifies them. Never reads profile contents. */
export function detectSessions(fromDir: string): SessionReport {
  const profilesDir = join(fromDir, "profiles")
  const report: SessionReport = { whatsapp: [], unsupported: [] }
  if (!existsSync(profilesDir)) return report
  const names = readdirSync(profilesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
  for (const name of names) {
    const dir = join(profilesDir, name)
    if (name.startsWith("WhatsAppMd_")) {
      const db = join(dir, "session.db")
      report.whatsapp.push({
        profile: name,
        source: db,
        action: existsSync(db) ? "adoptable" : "no session.db",
      })
    } else if (name.startsWith("Telegram")) {
      report.unsupported.push({ profile: name, protocol: "Telegram", reason: "TDLib profile, not supported yet" })
    } else if (name.startsWith("Signal")) {
      report.unsupported.push({ profile: name, protocol: "Signal", reason: "Signal profile, not supported yet" })
    } else {
      report.unsupported.push({ profile: name, protocol: name.split("_")[0] || name, reason: "unknown nchat protocol" })
    }
  }
  return report
}

/** Default wa config dir helpers. */
export function waConfigDir(env: Record<string, string | undefined> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME
  return xdg ? join(xdg, WA_DIR) : join(homedir(), ".config", WA_DIR)
}

export function nchatConfigDir(env: Record<string, string | undefined> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME
  return xdg ? join(xdg, NCHAT_DIR) : join(homedir(), ".config", NCHAT_DIR)
}

/** Sidecar session path: WA_SESSION_DB wins, else wa's own session.db. */
export function sessionDbPath(env: Record<string, string | undefined> = process.env): string {
  if (env.WA_SESSION_DB) return env.WA_SESSION_DB
  if (platform() === "darwin") {
    return join(homedir(), "Library", "Application Support", "wa", "session.db")
  }
  const base = env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(base, "wa", "session.db")
}

// ---------------------------------------------------------------------------
// merge + write
// ---------------------------------------------------------------------------

export interface ImportResult {
  from: string
  out: string
  dryRun: boolean
  keys: { mapped: number; unmapped: { action: string; value: string; reason: string }[] }
  theme: { mapped: number; ignored: { param: string; value: string; reason: string }[] }
  app: { honored: number; ignored: { param: string; value: string; reason: string }[] }
  session: SessionReport
  backup?: string
  wrote: boolean
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function mergeSection(existing: unknown, incoming: Record<string, unknown>): Record<string, unknown> {
  const base = isPlainObject(existing) ? existing : {}
  return { ...base, ...incoming }
}

const SESSION_WARNING =
  "WARNING: nchat and wa must NEVER run against the same session at the same time. " +
  "Stop nchat completely before starting wa, or WhatsApp will kick one of them."

export interface ImportOptions {
  from?: string
  out?: string
  dryRun?: boolean
  adoptSession?: boolean
  env?: Record<string, string | undefined>
  now?: Date
}

export function importNchat(opts: ImportOptions = {}): ImportResult {
  const env = opts.env ?? process.env
  const from = opts.from ?? nchatConfigDir(env)
  const out = opts.out ?? join(waConfigDir(env), "config.json")
  const dryRun = !!opts.dryRun
  const now = opts.now ?? new Date()

  if (!existsSync(from)) {
    throw new Error(`nchat config dir not found: ${from} (use --from <dir>)`)
  }

  const keyConf = readConf(from, "key.conf")
  const colorConf = readConf(from, "color.conf")
  const appConf = readConf(from, "app.conf")
  if (!keyConf && !colorConf && !appConf) {
    throw new Error(`no nchat config files found in ${from}`)
  }

  const keyImport = keyConf ? importKeys(keyConf) : { keys: {}, mapped: [], unmapped: [] }
  const colorImport = colorConf ? importColors(colorConf) : { theme: {}, mapped: [], ignored: [] }
  const appImport = appConf ? importApp(appConf) : { app: {}, honored: [], ignored: [] }

  // merge into existing config.json without clobbering unrelated keys
  let existing: Record<string, unknown> = {}
  const outExists = existsSync(out)
  if (outExists) {
    const raw = readFileSync(out, "utf8")
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!isPlainObject(parsed)) throw new Error("not an object")
      existing = parsed
    } catch {
      throw new Error(`existing ${out} is not valid JSON; refusing to clobber it`)
    }
  }

  const merged: Record<string, unknown> = { ...existing }
  if (Object.keys(keyImport.keys).length > 0) merged.keys = mergeSection(existing.keys, keyImport.keys)
  if (Object.keys(colorImport.theme).length > 0) merged.theme = mergeSection(existing.theme, colorImport.theme)
  if (Object.keys(appImport.app).length > 0) merged.app = mergeSection(existing.app, appImport.app)
  merged.imported = { from: "nchat", at: now.toISOString() }

  const result: ImportResult = {
    from,
    out,
    dryRun,
    keys: { mapped: keyImport.mapped.length, unmapped: keyImport.unmapped },
    theme: { mapped: colorImport.mapped.length, ignored: colorImport.ignored },
    app: { honored: appImport.honored.length, ignored: appImport.ignored },
    session: detectSessions(from),
    wrote: false,
  }

  if (!dryRun) {
    if (outExists) {
      const stamp = now.toISOString().replace(/[:.]/g, "-")
      result.backup = `${out}.bak-${stamp}`
      writeFileSync(result.backup, readFileSync(out))
      chmodSecure(result.backup, 0o600)
    }
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(merged, null, 2) + "\n")
    chmodSecure(out, 0o600)
    result.wrote = true
  }

  // session adoption: only with --adopt-session, only the first adoptable
  // WhatsApp profile, and never over an existing session.db
  if (opts.adoptSession) {
    const target = sessionDbPath(env)
    result.session.adopted = []
    result.session.refused = []
    const adoptable = result.session.whatsapp.filter((w) => w.action === "adoptable")
    for (const w of adoptable.slice(1)) {
      w.action = "skipped (multiple WhatsApp profiles; only the first is adopted)"
    }
    const first = adoptable[0]
    if (first) {
      if (existsSync(target)) {
        first.action = "refused"
        result.session.refused.push({ profile: first.profile, target, reason: "target session already exists; refusing to overwrite" })
      } else if (dryRun) {
        first.action = `would adopt -> ${target}`
      } else {
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(first.source, target)
        chmodSecure(target, 0o600)
        first.action = `adopted -> ${target}`
        result.session.adopted.push({ profile: first.profile, target })
      }
    }
  }

  return result
}

// ---------------------------------------------------------------------------
// human summary
// ---------------------------------------------------------------------------

export function formatSummary(r: ImportResult): string {
  const lines: string[] = []
  lines.push(`nchat import${r.dryRun ? " (dry run)" : ""} from ${r.from}`)
  lines.push(`keys: ${r.keys.mapped} mapped, ${r.keys.unmapped.length} unmapped`)
  for (const u of r.keys.unmapped) {
    lines.push(`  unmapped ${u.action}=${u.value}: ${u.reason}`)
  }
  lines.push(`theme: ${r.theme.mapped} overrides, ${r.theme.ignored.length} ignored`)
  for (const i of r.theme.ignored) {
    lines.push(`  ignored ${i.param}=${i.value}: ${i.reason}`)
  }
  lines.push(`app: ${r.app.honored} honored, ${r.app.ignored.length} ignored`)
  for (const i of r.app.ignored) {
    lines.push(`  ignored ${i.param}=${i.value}: ${i.reason}`)
  }
  for (const w of r.session.whatsapp) {
    lines.push(`session ${w.profile}: ${w.action}`)
  }
  for (const u of r.session.unsupported) {
    lines.push(`session ${u.profile}: not supported yet (${u.protocol}: ${u.reason})`)
  }
  for (const x of r.session.refused ?? []) {
    lines.push(`session ${x.profile}: refused (${x.reason})`)
  }
  if (r.session.adopted && r.session.adopted.length > 0) {
    lines.push("")
    lines.push(SESSION_WARNING)
  }
  if (r.backup) lines.push(`backup of previous config: ${r.backup}`)
  lines.push(r.dryRun ? `would write ${r.out}` : `wrote ${r.out}`)
  return lines.join("\n") + "\n"
}
