// The sidecar state a status reply names.
//
// The sidecar is not one thing: an endpoint that nothing answers, a sidecar
// that is up but not connected to WhatsApp, and a sidecar that is connected
// are three different problems. The status reply has to tell them apart, and
// it has to name the repair.

import assert from "node:assert/strict"
import { test } from "node:test"
import {
  SIDECAR_RESTART_ACTION,
  SIDECAR_UP_REASON,
  SIDECAR_UNREACHABLE_REASON,
} from "../../src/daemon/daemon.ts"
import { Client, setup, teardown } from "./helpers.ts"

test("status names the sidecar as connected when WhatsApp is connected", async () => {
  const rig = await setup()
  try {
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.sidecar, "connected")
    assert.equal(st.reason, "")
    assert.equal(st.action, "")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status names the sidecar as up when it does not answer WhatsApp", async () => {
  const rig = await setup()
  try {
    rig.net.connected = false
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.sidecar, "up")
    assert.equal(st.reason, SIDECAR_UP_REASON)
    assert.equal(st.action, SIDECAR_RESTART_ACTION)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status names the sidecar as unreachable when it does not answer at all", async () => {
  const rig = await setup()
  try {
    rig.net.status = () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5123"))
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.sidecar, "unreachable")
    assert.match(String(st.reason), /ECONNREFUSED/)
    assert.equal(st.action, SIDECAR_RESTART_ACTION)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status names an unreachable sidecar when the daemon has no adapter", async () => {
  // A network that never comes up: the daemon has no adapter to ask.
  const rig = await setup({
    network: async () => {
      throw new Error("the sidecar has published no endpoint")
    },
  })
  try {
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.sidecar, "unreachable")
    assert.equal(st.reason, SIDECAR_UNREACHABLE_REASON)
    assert.equal(st.action, SIDECAR_RESTART_ACTION)
    c.close()
  } finally {
    await teardown(rig)
  }
})
