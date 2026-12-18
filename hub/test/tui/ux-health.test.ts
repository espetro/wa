import assert from "node:assert/strict"
import { test } from "node:test"
import { HEALTH_STATES, type HealthState } from "../../src/health.ts"
import { harness, settle } from "./harness.ts"

// The status bar and the health dialog per client state, in English and in two other languages.

const BAR: Record<HealthState, string> = {
  ready: "ready",
  syncing: "syncing 40%",
  connecting: "connecting to WhatsApp",
  reconnecting: "reconnecting… (try 3)",
  logged_out: "not linked",
  error: "error",
  sidecar_down: "WhatsApp sidecar down",
  disconnected: "disconnected",
}

async function until(h: Awaited<ReturnType<typeof harness>>, state: HealthState): Promise<void> {
  h.hub.health = state
  await h.controller.refresh()
  await settle()
  h.app.settle()
}

test("the status bar names every client state, not just connected or not", async () => {
  const h = await harness({}, 120, 30)
  try {
    for (const state of HEALTH_STATES) {
      await until(h, state)
      assert.equal(h.controller.state.health?.state, state)
      assert.ok(h.screen()[0]!.includes(BAR[state]), `${state}: ${h.screen()[0]}`)
    }
  } finally {
    await h.close()
  }
})

test("H opens the health dialog with the state, hint, last error and diagnostics; r refreshes, esc closes", async () => {
  const h = await harness({ health: "reconnecting" }, 120, 40)
  try {
    h.app.press("H")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.mode, "health")
    const text = h.screen().join("\n")
    assert.ok(text.includes("WhatsApp health"))
    assert.ok(text.includes("reconnecting… (try 3)"))
    assert.ok(text.includes("retrying with backoff"), "hint")
    assert.ok(text.includes("reconnect attempt 3, next in"), "reconnect detail")
    assert.ok(text.includes("no such host"), "the client's own error text")
    assert.ok(text.includes("[connect_failed]"))
    assert.ok(text.includes("hub log: /tmp/wa-fixture/state/hub.log"))
    assert.ok(text.includes("r refresh · esc close"), "footer")
    const before = h.hub.requests.filter((r) => r.method === "health").length
    h.hub.health = "ready"
    h.app.press("r")
    await settle()
    h.app.settle()
    assert.ok(h.hub.requests.filter((r) => r.method === "health").length > before)
    assert.ok(h.screen().join("\n").includes("Connected and idle"))
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
  } finally {
    await h.close()
  }
})

test("logged_out hint points at the link key; error states pick the sentence by code", async () => {
  const h = await harness({ health: "logged_out" }, 120, 40)
  try {
    h.app.press("H")
    await settle()
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("Press L to link this device"))
    h.app.press("escape")
    await until(h, "error")
    h.app.press("H")
    await settle()
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("Another client took over this session"))
  } finally {
    await h.close()
  }
})

test("counts use plurals: offline events and history chunks", async () => {
  const h = await harness({ health: "syncing" }, 120, 40)
  try {
    h.app.press("H")
    await settle()
    h.app.settle()
    const text = h.screen().join("\n")
    assert.ok(text.includes("12 offline events pending"))
    assert.ok(text.includes("2 history chunks received"))
    assert.ok(text.includes("history sync: 40%"))
  } finally {
    await h.close()
  }
})

test("a hub without health keeps the binary bar and the dialog says so", async () => {
  const h = await harness({ healthMethod: false }, 120, 40)
  try {
    assert.equal(h.controller.state.health, null)
    assert.ok(h.screen()[0]!.includes("connected"))
    h.app.press("H")
    await settle()
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("does not report client health"))
  } finally {
    await h.close()
  }
})

test("the health state is translated: es status bar and de dialog", async () => {
  const es = await harness({ health: "logged_out" }, 120, 30, "es")
  try {
    assert.ok(es.screen()[0]!.includes("sin vincular"))
  } finally {
    await es.close()
  }
  const de = await harness({ health: "reconnecting" }, 120, 40, "de")
  try {
    de.app.press("H")
    await settle()
    de.app.settle()
    const text = de.screen().join("\n")
    assert.ok(text.includes("WhatsApp-Zustand"))
    assert.ok(text.includes("verbinde neu… (Versuch 3)"))
  } finally {
    await de.close()
  }
})

test("the footer and the help list the health key", async () => {
  const h = await harness({}, 160, 40)
  try {
    assert.ok(h.screen().join("\n").includes("H health"), "footer hint")
    h.app.press("?")
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("client health and diagnostics"), "help entry")
  } finally {
    await h.close()
  }
})
