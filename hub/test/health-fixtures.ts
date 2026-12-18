// One NetHealth per state, for fake hubs, fake sidecars, the TUI fixture rig and the tests.
// Everything is invented: no real account, no real errors.

import { HEALTH_STATES, healthToWire, hubHealth, type HealthState, type NetHealth } from "../src/health.ts"

export { HEALTH_STATES }
export const FIXTURE_NOW = 1_800_000_000

export function netHealthFor(state: HealthState, now = FIXTURE_NOW): NetHealth {
  const h: NetHealth = {
    state,
    connected: false,
    loggedIn: true,
    since: now - 180,
    now,
    account: { jid: "15550001111@s.whatsapp.net", pushName: "Test Phone" },
    lastConnected: now - 3600,
    reconnect: { active: false, attempt: 0 },
    sync: { offlinePending: 0, offlineDone: true, historyChunks: 4, historyProgress: 100 },
    warnings: [],
    source: "sidecar",
  }
  switch (state) {
    case "ready":
      h.connected = true
      break
    case "syncing":
      h.connected = true
      h.sync = { offlinePending: 12, offlineDone: false, historyChunks: 2, historyProgress: 40, historyLastAt: now - 5 }
      break
    case "connecting":
      h.since = now - 4
      break
    case "reconnecting":
      h.lastDisconnect = now - 42
      h.lastError = { message: "dial tcp: lookup web.whatsapp.com: no such host", code: "connect_failed", at: now - 10, permanent: false }
      h.reconnect = { active: true, attempt: 3, backoffMs: 8000, nextAt: now + 6 }
      break
    case "logged_out":
      h.loggedIn = false
      delete h.account
      delete h.lastConnected
      h.lastError = { message: "logged out by WhatsApp: 401", code: "logged_out_401", at: now - 180, permanent: true }
      break
    case "error":
      h.lastDisconnect = now - 60
      h.lastError = { message: "WhatsApp ended the session: stream replaced", code: "stream_replaced", at: now - 60, permanent: true }
      break
    case "sidecar_down":
      h.loggedIn = false
      delete h.account
      delete h.lastConnected
      h.source = "hub"
      h.lastError = { message: "connect ENOENT /tmp/whatsapp-tui-api.sock", code: "sidecar_unreachable", at: now - 2, permanent: false }
      break
    case "disconnected":
      h.source = "status-fallback"
      h.warnings = ["sidecar_lacks_health"]
      break
  }
  return h
}

/** What the whatsapp-tui sidecar's `health` method returns (snake_case). */
export function sidecarWire(h: NetHealth): Record<string, unknown> {
  return {
    health: {
      v: 1,
      state: h.state,
      connected: h.connected,
      logged_in: h.loggedIn,
      since: h.since,
      now: h.now,
      ...(h.account ? { account: { jid: h.account.jid, push_name: h.account.pushName } } : {}),
      ...(h.lastConnected ? { last_connected: h.lastConnected } : {}),
      ...(h.lastDisconnect ? { last_disconnect: h.lastDisconnect } : {}),
      ...(h.lastError ? { last_error: h.lastError } : {}),
      reconnect: { active: h.reconnect.active, attempt: h.reconnect.attempt, backoff_ms: h.reconnect.backoffMs, next_at: h.reconnect.nextAt },
      sync: {
        offline_pending: h.sync.offlinePending,
        offline_done: h.sync.offlineDone,
        history_chunks: h.sync.historyChunks,
        history_progress: h.sync.historyProgress,
        history_last_at: h.sync.historyLastAt,
      },
      warnings: h.warnings,
    },
    send_allowed: true,
  }
}

/** What the hub's `health` method returns for the fixture state. */
export function hubWire(state: HealthState, profile = "reader", sendAllowed = true, now = FIXTURE_NOW): Record<string, unknown> {
  return healthToWire(
    hubHealth(netHealthFor(state, now), {
      sendAllowed,
      profile,
      redactAccount: !sendAllowed,
      diagnostics: {
        hubEndpoint: "/tmp/wa-fixture/hub.sock",
        sidecarEndpoint: "/tmp/whatsapp-tui-api.sock",
        stateDir: "/tmp/wa-fixture/state",
        hubLog: "/tmp/wa-fixture/state/hub.log",
      },
    }),
  )
}
