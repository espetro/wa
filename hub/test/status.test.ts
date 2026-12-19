import assert from "node:assert/strict"
import { test } from "node:test"
import { shapeStatus, sidecarState } from "../src/status.ts"

test("shapeStatus tells the three sidecar states apart", () => {
  const unreachable = shapeStatus({ connected: false, sidecar: "unreachable" })
  assert.equal(unreachable.sidecar, "unreachable")
  assert.equal(unreachable.connected, false)
  assert.match(String(unreachable.reason), /did not answer on its published endpoint/)
  assert.equal(unreachable.action, "run `wa sidecar restart`")

  const up = shapeStatus({ connected: false, sidecar: "up" })
  assert.equal(up.sidecar, "up")
  assert.match(String(up.reason), /not connected/)
  assert.equal(up.action, "run `wa sidecar restart`")

  const connected = shapeStatus({ connected: true, sidecar: "connected" })
  assert.equal(connected.sidecar, "connected")
  assert.equal(connected.action, undefined)
})

test("shapeStatus points at wa pair when no device is linked", () => {
  const out = shapeStatus({ connected: false, sidecar: "up", paired: false })
  assert.equal(out.action, "run `wa pair`")
  assert.match(String(out.reason), /no device is linked/)
})

test("shapeStatus keeps the logged-out contract", () => {
  const out = shapeStatus({ connected: false, logged_out: true, sidecar: "up" })
  assert.equal(out.loggedOut, true)
  // A device that was logged out was linked once, so the command that works
  // is `wa pair --force`: plain `wa pair` refuses to replace it.
  assert.equal(out.action, "unlink the device on your phone, then run `wa pair --force` again")
  assert.equal(out.sidecar, "up")
})

test("shapeStatus follows the link state the hub decided", () => {
  // Never linked: nothing to unlink on the phone, and plain `wa pair` works.
  const fresh = shapeStatus({ connected: false, logged_out: true, sidecar: "up", link_state: "never_linked", paired: false })
  assert.equal(fresh.action, "run `wa pair`")
  assert.equal(fresh.link_state, "never_linked")

  // Linked once, link gone: the device is still on the phone.
  const gone = shapeStatus({ connected: false, logged_out: true, sidecar: "up", link_state: "was_linked", paired: false })
  assert.equal(gone.action, "unlink the device on your phone, then run `wa pair --force` again")
  assert.equal(gone.link_state, "was_linked")
})

test("shapeStatus reports the paired flag only when it is true", () => {
  // The key is created with no value, so the record says nothing about it:
  // JSON drops it, and the value itself is undefined.
  assert.equal(shapeStatus({ connected: false, paired: false }).paired, undefined)
  assert.equal(JSON.stringify(shapeStatus({ connected: false, paired: false })).includes("paired"), false)
  assert.equal(shapeStatus({ connected: false, paired: true }).paired, true)
})

test("sidecarState falls back to the connection flag for an old daemon", () => {
  assert.equal(sidecarState({ connected: true }), "connected")
  assert.equal(sidecarState({ connected: false }), "unknown")
  assert.equal(sidecarState({ connected: false, sidecar: "up" }), "up")
})
