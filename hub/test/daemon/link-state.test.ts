// The status reply and the health reply carry the same link state.
//
// The daemon decides the link state once: the live fact (the store holds a
// linked device, or WhatsApp dropped the link) and the onboarding record
// (a device was linked once). The status reply's `action` and the health
// state's `logged_out` come from that one decision, so they cannot disagree
// with the doctor or with `wa status`.

import assert from "node:assert/strict"
import { test } from "node:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Client, setup, teardown } from "./helpers.ts"

function recordLink(rig: { stateDir: string }): void {
  writeFileSync(
    join(rig.stateDir, "onboard.json"),
    JSON.stringify({
      linkedAt: "2026-12-18T00:00:00.000Z",
      identity: { os: "macOS", browser: "wa" },
      version: "test",
    }),
  )
}

test("status: a device that was never linked names plain wa pair", async () => {
  const rig = await setup()
  try {
    rig.net.connected = false
    rig.net.paired = false
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.link_state, "never_linked")
    // There is no linked session: the same fact as the health state's
    // logged_out.
    assert.equal(st.logged_out, true)
    // Nothing was ever linked, so there is nothing to unlink on the phone and
    // plain `wa pair` is the command that works.
    assert.equal(st.action, "run `wa pair`")
    assert.ok(!String(st.reason).includes("logged this device out"), String(st.reason))
    const h = (await c.request("health", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(h.state, "logged_out")
    assert.equal(h.link_state, "never_linked")
    assert.ok(!String(h.hint).includes("unlink the device on your phone"), String(h.hint))
    assert.ok(String(h.hint).includes("wa pair"), String(h.hint))
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status: a device that was linked once names wa pair --force", async () => {
  const rig = await setup()
  try {
    rig.net.connected = false
    rig.net.paired = false
    recordLink(rig)
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.link_state, "was_linked")
    assert.equal(st.logged_out, true)
    // The phone still lists the device, so it has to be unlinked there first.
    assert.equal(st.action, "unlink the device on your phone, then run `wa pair --force` again")
    const h = (await c.request("health", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(h.state, "logged_out")
    assert.equal(h.link_state, "was_linked")
    assert.ok(String(h.hint).includes("wa pair --force"), String(h.hint))
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status: a linked device has no repair to name", async () => {
  const rig = await setup()
  try {
    rig.net.connected = true
    rig.net.paired = true
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.link_state, "linked")
    assert.equal(st.logged_out, false)
    assert.equal(st.action, "")
    const h = (await c.request("health", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(h.link_state, "linked")
    assert.notEqual(h.state, "logged_out")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status: an unknown link state claims nothing", async () => {
  const rig = await setup()
  try {
    rig.net.connected = false
    rig.net.paired = undefined
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.link_state, "unknown")
    assert.equal(st.logged_out, false)
    c.close()
  } finally {
    await teardown(rig)
  }
})
