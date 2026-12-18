// Client health: one structured model shared by the daemon, `wa status`, the MCP
// `wa_status` tool and the TUI. The sidecar computes the facts (see whatsapp-tui
// internal/messages/health.go, served as the `health` method); the hub adds the
// states only it can know (sidecar unreachable) and a hint per state.

import { LOGGED_OUT_MESSAGE } from "./status.ts"

export type HealthState =
  | "logged_out" // no linked session: pair first
  | "connecting" // first connect of this run
  | "reconnecting" // dropped, retrying with backoff
  | "syncing" // connected, offline or history sync in flight
  | "ready" // connected and idle
  | "error" // permanent failure, will not retry on its own
  | "sidecar_down" // the hub cannot reach the whatsapp sidecar at all
  | "disconnected" // old sidecar without `health`: only connected=false is known

export const HEALTH_STATES: readonly HealthState[] = [
  "logged_out",
  "connecting",
  "reconnecting",
  "syncing",
  "ready",
  "error",
  "sidecar_down",
  "disconnected",
]

export interface HealthError {
  message: string
  code?: string
  at: number
  permanent: boolean
}

/** What the sidecar reports (a subset; unknown fields are ignored). */
export interface NetHealth {
  state: HealthState
  connected: boolean
  loggedIn: boolean
  since: number
  now: number
  account?: { jid: string; pushName?: string }
  lastConnected?: number
  lastDisconnect?: number
  lastError?: HealthError
  reconnect: { active: boolean; attempt: number; backoffMs?: number; nextAt?: number }
  sync: {
    offlinePending: number
    offlineDone: boolean
    historyChunks: number
    historyProgress?: number
    historyLastAt?: number
  }
  warnings: string[]
  keepAlive?: { errors: number; lastSuccess?: number }
  /** `sidecar` when it served `health`, `status-fallback` for an older sidecar, `hub` when the hub made it up. */
  source: "sidecar" | "status-fallback" | "hub"
}

export interface Diagnostics {
  hubSocket?: string
  sidecarSocket?: string
  stateDir?: string
  hubLog?: string
  sidecarLog?: string
}

/** What `health` returns over the hub protocol. */
export interface HubHealth extends NetHealth {
  v: 1
  sendAllowed: boolean
  profile: string
  /** One short actionable sentence (English; the TUI localizes by state). */
  hint: string
  /** One line: state, since, error. */
  summary: string
  diagnostics: Diagnostics
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

/** Parse the sidecar's `health` result ({health:{...}}); null if it is not one. */
export function parseSidecarHealth(raw: unknown): NetHealth | null {
  const h = rec(rec(raw).health)
  const state = str(h.state)
  if (!state || !(HEALTH_STATES as readonly string[]).includes(state)) return null
  const reconnect = rec(h.reconnect)
  const sync = rec(h.sync)
  const err = rec(h.last_error)
  const account = rec(h.account)
  const keep = rec(h.keepalive)
  const out: NetHealth = {
    state: state as HealthState,
    connected: h.connected === true,
    loggedIn: h.logged_in === true,
    since: num(h.since) ?? 0,
    now: num(h.now) ?? Math.floor(Date.now() / 1000),
    reconnect: { active: reconnect.active === true, attempt: num(reconnect.attempt) ?? 0 },
    sync: {
      offlinePending: num(sync.offline_pending) ?? 0,
      offlineDone: sync.offline_done === true,
      historyChunks: num(sync.history_chunks) ?? 0,
    },
    warnings: Array.isArray(h.warnings) ? h.warnings.filter((w): w is string => typeof w === "string") : [],
    source: "sidecar",
  }
  const backoffMs = num(reconnect.backoff_ms)
  if (backoffMs !== undefined) out.reconnect.backoffMs = backoffMs
  const nextAt = num(reconnect.next_at)
  if (nextAt !== undefined) out.reconnect.nextAt = nextAt
  const progress = num(sync.history_progress)
  if (progress !== undefined) out.sync.historyProgress = progress
  const histAt = num(sync.history_last_at)
  if (histAt !== undefined) out.sync.historyLastAt = histAt
  if (str(account.jid)) {
    out.account = { jid: String(account.jid) }
    const pushName = str(account.push_name)
    if (pushName) out.account.pushName = pushName
  }
  const lc = num(h.last_connected)
  if (lc !== undefined) out.lastConnected = lc
  const ld = num(h.last_disconnect)
  if (ld !== undefined) out.lastDisconnect = ld
  if (str(err.message)) {
    out.lastError = { message: String(err.message), at: num(err.at) ?? 0, permanent: err.permanent === true }
    const code = str(err.code)
    if (code) out.lastError.code = code
  }
  if (num(keep.errors)) {
    out.keepAlive = { errors: num(keep.errors) ?? 0 }
    const ls = num(keep.last_success)
    if (ls !== undefined) out.keepAlive.lastSuccess = ls
  }
  return out
}

function base(state: HealthState, now: number, source: NetHealth["source"]): NetHealth {
  return {
    state,
    connected: false,
    loggedIn: false,
    since: now,
    now,
    reconnect: { active: false, attempt: 0 },
    sync: { offlinePending: 0, offlineDone: false, historyChunks: 0 },
    warnings: [],
    source,
  }
}

/** An old sidecar: only `status` exists, so connected is all we know. */
export function healthFromStatus(connected: boolean, now: number): NetHealth {
  const h = base(connected ? "ready" : "disconnected", now, "status-fallback")
  h.connected = connected
  h.loggedIn = connected
  h.warnings = ["sidecar_lacks_health"]
  return h
}

/** The hub could not reach the sidecar. */
export function healthSidecarDown(message: string, now: number, since?: number): NetHealth {
  const h = base("sidecar_down", now, "hub")
  if (since !== undefined) h.since = since
  h.lastError = { message, code: "sidecar_unreachable", at: now, permanent: false }
  return h
}

/** The actionable hint for a health snapshot. */
export function hintFor(h: NetHealth, d: Diagnostics = {}): string {
  const logs = [d.hubLog, d.sidecarLog ?? "the whatsapp-tui server.log (in its cache dir)"].filter(Boolean).join(" and ")
  switch (h.state) {
    case "logged_out":
      // The same contract the CLI, the MCP server and the doctor use: wa
      // never re-pairs on its own, so the user has to unlink the device and
      // pair it again. `wa pair` is the command; there is no `wa onboard`.
      return `No linked WhatsApp session. ${LOGGED_OUT_MESSAGE}`
    case "connecting":
      return "Connecting to WhatsApp. If this lasts more than a minute, check the network and " + logs + "."
    case "reconnecting": {
      const r = h.reconnect
      const retry = r.active
        ? `retry ${r.attempt}${r.nextAt ? ` due ${new Date(r.nextAt * 1000).toISOString().slice(11, 19)}Z` : ""}`
        : "retrying"
      const why = h.lastError ? ` Last error: ${h.lastError.message}.` : ""
      return `Connection dropped; ${retry}, backoff caps at 30s.${why} Messages sent now will fail. If it persists, check the network and ${logs}; if the sidecar looks wedged, \`wa sidecar restart\` (add --dry-run to preview).`
    }
    case "syncing": {
      const bits: string[] = []
      if (h.sync.offlinePending > 0) bits.push(`${h.sync.offlinePending} offline events pending`)
      if (h.sync.historyProgress !== undefined) bits.push(`history ${h.sync.historyProgress}%`)
      return `Connected and catching up (${bits.join(", ") || "sync in progress"}). Reads work; chats and history may be incomplete until it finishes.`
    }
    case "ready":
      return h.warnings.includes("keepalive_timeout")
        ? "Connected, but keepalive pings are failing: the link may be about to drop. Check the network."
        : h.source === "status-fallback"
          ? "Connected. The sidecar is older and reports no sync or error detail; update whatsapp-tui for full health."
          : "Connected and idle. Nothing to do."
    case "error": {
      const code = h.lastError?.code
      const detail = h.lastError ? ` (${h.lastError.message})` : ""
      if (code === "stream_replaced")
        return `Another client took over this session${detail}. Close the other whatsapp-tui/whatsmeow process using the same session, then run \`wa sidecar restart\`.`
      if (code === "client_outdated")
        return `WhatsApp rejected this client version${detail}. Update whatsapp-tui (whatsmeow) and rebuild the sidecar.`
      if (code === "temporary_ban")
        return `WhatsApp temporarily banned this account${detail}. Stop sending and wait for the ban to expire; do not retry in a loop.`
      return `Permanent failure${detail}; it will not retry on its own. Restart the sidecar after fixing the cause (\`wa sidecar restart\`); see ${logs}.`
    }
    case "sidecar_down":
      return `The hub cannot reach the WhatsApp sidecar${d.sidecarSocket ? ` at ${d.sidecarSocket}` : ""}. Start whatsapp-tui (the sidecar) or run \`wa doctor\`; see ${logs}.`
    case "disconnected":
      return "Not connected to WhatsApp (this sidecar cannot say why). Check the network and the sidecar log; update whatsapp-tui for detailed health."
  }
}

function ago(secs: number): string {
  if (secs < 5) return "just now"
  if (secs < 90) return `${Math.round(secs)}s ago`
  if (secs < 5400) return `${Math.round(secs / 60)}m ago`
  if (secs < 129600) return `${Math.round(secs / 3600)}h ago`
  return `${Math.round(secs / 86400)}d ago`
}

const iso = (t: number): string => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, "Z")

/** One line: `ready since 2026-... (3m ago)`, plus the last error when there is one. */
export function summaryFor(h: NetHealth): string {
  const age = h.now - h.since
  let s = `${h.state}`
  if (h.state === "reconnecting" && h.reconnect.attempt > 0) s += ` (attempt ${h.reconnect.attempt})`
  if (h.state === "syncing" && h.sync.historyProgress !== undefined) s += ` (history ${h.sync.historyProgress}%)`
  s += ` since ${iso(h.since)} (${ago(age)})`
  if (h.lastError && h.state !== "ready") s += `; last error: ${h.lastError.message}`
  return s
}

/** Build the hub-level health from the sidecar's. */
export function hubHealth(
  net: NetHealth,
  extra: { sendAllowed: boolean; profile: string; diagnostics: Diagnostics; redactAccount: boolean },
): HubHealth {
  const n: NetHealth = { ...net }
  if (extra.redactAccount) delete n.account
  return {
    ...n,
    v: 1,
    sendAllowed: extra.sendAllowed,
    profile: extra.profile,
    hint: hintFor(n, extra.diagnostics),
    summary: summaryFor(n),
    diagnostics: extra.diagnostics,
  }
}

/** The JSON shape on the wire (snake_case, like the rest of the hub protocol). */
export function healthToWire(h: HubHealth): Record<string, unknown> {
  const out: Record<string, unknown> = {
    v: h.v,
    state: h.state,
    source: h.source,
    connected: h.connected,
    logged_in: h.loggedIn,
    since: h.since,
    now: h.now,
    send_allowed: h.sendAllowed,
    profile: h.profile,
    reconnect: {
      active: h.reconnect.active,
      attempt: h.reconnect.attempt,
      ...(h.reconnect.backoffMs !== undefined ? { backoff_ms: h.reconnect.backoffMs } : {}),
      ...(h.reconnect.nextAt !== undefined ? { next_at: h.reconnect.nextAt } : {}),
    },
    sync: {
      offline_pending: h.sync.offlinePending,
      offline_done: h.sync.offlineDone,
      history_chunks: h.sync.historyChunks,
      ...(h.sync.historyProgress !== undefined ? { history_progress: h.sync.historyProgress } : {}),
      ...(h.sync.historyLastAt !== undefined ? { history_last_at: h.sync.historyLastAt } : {}),
    },
    warnings: h.warnings,
    hint: h.hint,
    summary: h.summary,
    diagnostics: {
      ...(h.diagnostics.hubSocket ? { hub_socket: h.diagnostics.hubSocket } : {}),
      ...(h.diagnostics.sidecarSocket ? { sidecar_socket: h.diagnostics.sidecarSocket } : {}),
      ...(h.diagnostics.stateDir ? { state_dir: h.diagnostics.stateDir } : {}),
      ...(h.diagnostics.hubLog ? { hub_log: h.diagnostics.hubLog } : {}),
      ...(h.diagnostics.sidecarLog ? { sidecar_log: h.diagnostics.sidecarLog } : {}),
    },
  }
  if (h.account) out.account = { jid: h.account.jid, ...(h.account.pushName ? { push_name: h.account.pushName } : {}) }
  if (h.lastConnected !== undefined) out.last_connected = h.lastConnected
  if (h.lastDisconnect !== undefined) out.last_disconnect = h.lastDisconnect
  if (h.lastError) out.last_error = h.lastError
  if (h.keepAlive)
    out.keepalive = { errors: h.keepAlive.errors, ...(h.keepAlive.lastSuccess ? { last_success: h.keepAlive.lastSuccess } : {}) }
  return out
}

/** Parse the hub wire shape back (CLI, MCP and TUI side). Tolerates a plain old `status` result. */
export function healthFromWire(raw: unknown): HubHealth | null {
  const r = rec(raw)
  const state = str(r.state)
  if (!state || !(HEALTH_STATES as readonly string[]).includes(state)) return null
  const net = parseSidecarHealth({ health: r })
  if (!net) return null
  const diag = rec(r.diagnostics)
  const d: Diagnostics = {}
  if (str(diag.hub_socket)) d.hubSocket = String(diag.hub_socket)
  if (str(diag.sidecar_socket)) d.sidecarSocket = String(diag.sidecar_socket)
  if (str(diag.state_dir)) d.stateDir = String(diag.state_dir)
  if (str(diag.hub_log)) d.hubLog = String(diag.hub_log)
  if (str(diag.sidecar_log)) d.sidecarLog = String(diag.sidecar_log)
  const source = str(r.source)
  net.source = source === "status-fallback" || source === "hub" ? source : "sidecar"
  return {
    ...net,
    v: 1,
    sendAllowed: r.send_allowed === true,
    profile: str(r.profile) ?? "",
    hint: str(r.hint) ?? hintFor(net, d),
    summary: str(r.summary) ?? summaryFor(net),
    diagnostics: d,
  }
}

/** Multi-line human text for `wa status`. Every line is `key: value` so an agent can read it cold. */
export function renderHealthLines(h: HubHealth): string[] {
  const lines: string[] = []
  lines.push(`state: ${h.state}`)
  lines.push(`summary: ${h.summary}`)
  lines.push(`hint: ${h.hint}`)
  lines.push(`connected: ${h.connected ? "yes" : "no"}`)
  lines.push(`logged_in: ${h.loggedIn ? "yes" : "no"}`)
  lines.push(`send_allowed: ${h.sendAllowed ? "yes" : "no"}`)
  lines.push(`profile: ${h.profile}`)
  lines.push(`since: ${iso(h.since)} (${ago(h.now - h.since)})`)
  if (h.account) lines.push(`account: ${h.account.pushName ? `${h.account.pushName} ` : ""}${h.account.jid}`)
  if (h.lastConnected) lines.push(`last_connected: ${iso(h.lastConnected)} (${ago(h.now - h.lastConnected)})`)
  if (h.lastDisconnect) lines.push(`last_disconnect: ${iso(h.lastDisconnect)} (${ago(h.now - h.lastDisconnect)})`)
  if (h.lastError) {
    const e = h.lastError
    lines.push(
      `last_error: ${e.message}${e.code ? ` [${e.code}]` : ""}${e.at ? ` at ${iso(e.at)} (${ago(h.now - e.at)})` : ""}${e.permanent ? " permanent" : ""}`,
    )
  }
  if (h.reconnect.active || h.reconnect.attempt > 0) {
    const r = h.reconnect
    lines.push(
      `reconnect: attempt ${r.attempt}${r.backoffMs !== undefined ? `, backoff ${r.backoffMs}ms` : ""}${r.nextAt ? `, next ${iso(r.nextAt)}` : ""}`,
    )
  }
  const s = h.sync
  if (h.connected || s.historyChunks > 0 || s.offlinePending > 0) {
    lines.push(
      `sync: offline_pending=${s.offlinePending} offline_done=${s.offlineDone ? "yes" : "no"} history_chunks=${s.historyChunks} history_progress=${s.historyProgress !== undefined ? `${s.historyProgress}%` : "unknown"}`,
    )
  }
  if (h.warnings.length > 0) lines.push(`warnings: ${h.warnings.join(", ")}`)
  if (h.keepAlive) lines.push(`keepalive: ${h.keepAlive.errors} failed pings`)
  lines.push(`source: ${h.source}`)
  const d = h.diagnostics
  for (const [k, v] of [
    ["hub_socket", d.hubSocket],
    ["sidecar_socket", d.sidecarSocket],
    ["hub_log", d.hubLog],
    ["sidecar_log", d.sidecarLog],
    ["state_dir", d.stateDir],
  ] as const) {
    if (v) lines.push(`${k}: ${v}`)
  }
  return lines
}
