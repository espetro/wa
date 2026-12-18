// What the TUI says about client health: the status-bar label and the lines of the health dialog.
// Every sentence is a catalog key; the diagnostic values (error text from the client, paths, ids)
// are data and pass through untouched.

import type { HubHealth } from "../health.ts"
import { fmtDay, fmtTime } from "./model.ts"
import type { I18n } from "./i18n/index.ts"

export type HealthTone = "success" | "warning" | "destructive" | "info" | "muted" | "heading" | "plain"

/** The label of a health state in the status bar: a word, never colour alone. */
export function healthLabel(health: HubHealth, i18n: I18n): { text: string; tone: HealthTone } {
  const t = i18n.t
  switch (health.state) {
    case "ready":
      return { text: t(health.warnings.includes("keepalive_timeout") ? "status.wa.readyShaky" : "status.wa.ready"), tone: health.warnings.includes("keepalive_timeout") ? "warning" : "success" }
    case "syncing":
      return {
        text: health.sync.historyProgress !== undefined ? t("status.wa.syncingPercent", { percent: health.sync.historyProgress }) : t("status.wa.syncing"),
        tone: "info",
      }
    case "connecting":
      return { text: t("status.wa.connecting"), tone: "warning" }
    case "reconnecting":
      return {
        text: health.reconnect.attempt > 0 ? t("status.wa.reconnectingAttempt", { attempt: health.reconnect.attempt }) : t("status.wa.reconnecting"),
        tone: "destructive",
      }
    case "logged_out":
      return { text: t("status.wa.loggedOut"), tone: "warning" }
    case "error":
      return { text: t("status.wa.error"), tone: "destructive" }
    case "sidecar_down":
      return { text: t("status.wa.sidecarDown"), tone: "destructive" }
    case "disconnected":
      return { text: t("status.wa.disconnected"), tone: "destructive" }
  }
}

/** The localized hint of a state; an error picks its own sentence by the sidecar's error code. */
export function healthHint(health: HubHealth, i18n: I18n): string {
  const t = i18n.t
  if (health.state === "error") {
    const code = health.lastError?.code
    if (code === "stream_replaced") return t("health.hint.errorReplaced")
    if (code === "client_outdated") return t("health.hint.errorOutdated")
    if (code === "temporary_ban") return t("health.hint.errorBanned")
    return t("health.hint.error")
  }
  if (health.state === "ready" && health.warnings.includes("keepalive_timeout")) return t("health.hint.readyShaky")
  if (health.state === "ready" && health.source === "status-fallback") return t("health.hint.readyOld")
  const keys = {
    ready: "health.hint.ready",
    syncing: "health.hint.syncing",
    connecting: "health.hint.connecting",
    reconnecting: "health.hint.reconnecting",
    logged_out: "health.hint.loggedOut",
    sidecar_down: "health.hint.sidecarDown",
    disconnected: "health.hint.disconnected",
  } as const
  return t(keys[health.state])
}

export interface HealthLine {
  text: string
  tone: HealthTone
}

/** `Today 14:03` / `3 Mar 2026 14:03`, in the locale's own day form. */
function when(seconds: number, now: number, i18n: I18n): string {
  return `${fmtDay(seconds, now, { today: i18n.t("transcript.today"), yesterday: i18n.t("transcript.yesterday"), date: i18n.date })} ${fmtTime(seconds)}`
}

/** Everything the health dialog shows, top to bottom. Wrapping is left to the drawer. */
export function healthLines(health: HubHealth | null, i18n: I18n, now: number): HealthLine[] {
  const t = i18n.t
  if (!health) return [{ text: t("health.unknown"), tone: "muted" }]
  const label = healthLabel(health, i18n)
  const out: HealthLine[] = []
  out.push({ text: label.text, tone: label.tone })
  out.push({ text: healthHint(health, i18n), tone: "plain" })
  out.push({ text: "", tone: "plain" })
  out.push({ text: t("health.line.since", { when: when(health.since, now, i18n) }), tone: "muted" })
  out.push({ text: t(health.connected ? "health.line.connectedYes" : "health.line.connectedNo"), tone: "muted" })
  out.push({ text: t(health.loggedIn ? "health.line.linkedYes" : "health.line.linkedNo"), tone: "muted" })
  if (health.account) {
    out.push({ text: t("health.line.account", { account: health.account.pushName ? `${health.account.pushName} (${health.account.jid})` : health.account.jid }), tone: "muted" })
  }
  if (health.lastConnected) out.push({ text: t("health.line.lastConnected", { when: when(health.lastConnected, now, i18n) }), tone: "muted" })
  if (health.lastDisconnect) out.push({ text: t("health.line.lastDisconnect", { when: when(health.lastDisconnect, now, i18n) }), tone: "muted" })
  if (health.reconnect.active || health.reconnect.attempt > 0) {
    const next = health.reconnect.nextAt !== undefined ? Math.max(0, health.reconnect.nextAt - now) : -1
    out.push({
      text: next >= 0 ? t("health.line.reconnectNext", { attempt: health.reconnect.attempt, seconds: next }) : t("health.line.reconnect", { attempt: health.reconnect.attempt }),
      tone: "warning",
    })
  }
  if (health.connected || health.sync.historyChunks > 0 || health.sync.offlinePending > 0) {
    if (health.sync.offlinePending > 0) out.push({ text: t("health.line.offlinePending", { count: health.sync.offlinePending }), tone: "info" })
    if (health.sync.historyProgress !== undefined) out.push({ text: t("health.line.history", { percent: health.sync.historyProgress }), tone: "muted" })
    else if (health.sync.historyChunks > 0) out.push({ text: t("health.line.historyUnknown"), tone: "muted" })
    if (health.sync.historyChunks > 0) out.push({ text: t("health.line.historyChunks", { count: health.sync.historyChunks }), tone: "muted" })
  }
  if (health.keepAlive) out.push({ text: t("health.line.keepalive", { count: health.keepAlive.errors }), tone: "warning" })
  if (health.lastError) {
    out.push({ text: "", tone: "plain" })
    out.push({ text: t("health.line.lastError", { when: health.lastError.at ? when(health.lastError.at, now, i18n) : "-" }), tone: "destructive" })
    // the client's own words: diagnostic data, shown as received
    out.push({ text: `  ${health.lastError.message}${health.lastError.code ? ` [${health.lastError.code}]` : ""}`, tone: "plain" })
  }
  const d = health.diagnostics
  const paths: [string, string | undefined][] = [
    ["health.line.hubLog", d.hubLog],
    ["health.line.sidecarEndpoint", d.sidecarEndpoint],
    ["health.line.hubEndpoint", d.hubEndpoint],
  ]
  const shown = paths.filter(([, v]) => v)
  if (shown.length > 0) {
    out.push({ text: "", tone: "plain" })
    for (const [key, value] of shown) out.push({ text: t(key, { path: value as string }), tone: "muted" })
  }
  if (health.source === "status-fallback") out.push({ text: t("health.line.oldSidecar"), tone: "muted" })
  return out
}
