import assert from "node:assert/strict"
import { test } from "node:test"
import {
  HEALTH_STATES,
  healthFromStatus,
  healthFromWire,
  healthSidecarDown,
  hintFor,
  parseSidecarHealth,
  renderHealthLines,
  summaryFor,
} from "../src/health.ts"
import { FIXTURE_NOW, hubWire, netHealthFor, sidecarWire } from "./health-fixtures.ts"

test("sidecar wire parses into the state model for every state", () => {
  for (const state of HEALTH_STATES) {
    const h = parseSidecarHealth(sidecarWire(netHealthFor(state)))
    assert.ok(h, state)
    assert.equal(h.state, state)
  }
})

test("parse keeps detail: reconnect, sync, last error, account", () => {
  const h = parseSidecarHealth(sidecarWire(netHealthFor("reconnecting")))!
  assert.equal(h.reconnect.attempt, 3)
  assert.equal(h.reconnect.backoffMs, 8000)
  assert.equal(h.lastError?.code, "connect_failed")
  assert.equal(h.account?.pushName, "Test Phone")
  const s = parseSidecarHealth(sidecarWire(netHealthFor("syncing")))!
  assert.equal(s.sync.historyProgress, 40)
  assert.equal(s.sync.offlinePending, 12)
})

test("garbage and unknown states are rejected", () => {
  assert.equal(parseSidecarHealth(null), null)
  assert.equal(parseSidecarHealth({ health: { state: "bogus" } }), null)
  assert.equal(parseSidecarHealth({ connected: true }), null)
})

test("fallbacks: old sidecar from status, unreachable sidecar", () => {
  const up = healthFromStatus(true, FIXTURE_NOW)
  assert.equal(up.state, "ready")
  assert.deepEqual(up.warnings, ["sidecar_lacks_health"])
  assert.equal(healthFromStatus(false, FIXTURE_NOW).state, "disconnected")
  const down = healthSidecarDown("ENOENT", FIXTURE_NOW, FIXTURE_NOW - 30)
  assert.equal(down.state, "sidecar_down")
  assert.equal(down.since, FIXTURE_NOW - 30)
  assert.equal(down.lastError?.message, "ENOENT")
})

test("every state has a distinct, actionable hint", () => {
  const hints = new Set<string>()
  for (const state of HEALTH_STATES) hints.add(hintFor(netHealthFor(state)))
  assert.equal(hints.size, HEALTH_STATES.length)
  assert.match(hintFor(netHealthFor("logged_out")), /wa onboard/)
  assert.match(hintFor(netHealthFor("error"), { hubLog: "/x/hub.log" }), /Another client took over/)
  assert.match(hintFor(netHealthFor("reconnecting")), /no such host/)
  assert.match(hintFor(netHealthFor("sidecar_down"), { sidecarSocket: "/s.sock" }), /\/s\.sock/)
  const ka = netHealthFor("ready")
  ka.warnings = ["keepalive_timeout"]
  assert.match(hintFor(ka), /keepalive/)
})

test("summary names state, since and the last error when unhealthy", () => {
  assert.match(summaryFor(netHealthFor("ready")), /^ready since 2027-01-15T07:57:00Z \(3m ago\)$/)
  assert.match(summaryFor(netHealthFor("reconnecting")), /reconnecting \(attempt 3\).*last error: dial tcp/)
  assert.match(summaryFor(netHealthFor("syncing")), /history 40%/)
})

test("hub wire round trips, and agents never see the account", () => {
  const human = healthFromWire(hubWire("ready", "human", true))!
  assert.equal(human.account?.jid, "15550001111@s.whatsapp.net")
  assert.equal(human.sendAllowed, true)
  const agent = healthFromWire(hubWire("ready", "reader", false))!
  assert.equal(agent.account, undefined)
  assert.equal(agent.sendAllowed, false)
  assert.equal(agent.diagnostics.hubLog, "/tmp/wa-fixture/state/hub.log")
})

test("text rendering is key: value lines an agent can read cold", () => {
  const lines = renderHealthLines(healthFromWire(hubWire("reconnecting"))!)
  assert.equal(lines[0], "state: reconnecting")
  for (const l of lines) assert.match(l, /^[a-z_]+: /)
  assert.ok(lines.some((l) => l.startsWith("last_error: dial tcp")))
  assert.ok(lines.some((l) => l.startsWith("reconnect: attempt 3, backoff 8000ms")))
  assert.ok(lines.some((l) => l.startsWith("hub_log: ")))
})
