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
  assert.equal(out.action, "unlink the device on your phone, then run `wa pair` again")
  assert.equal(out.sidecar, "up")
})

test("shapeStatus reports the paired flag only when it is true", () => {
  assert.equal("paired" in shapeStatus({ connected: false, paired: false }), false)
  assert.equal(shapeStatus({ connected: false, paired: true }).paired, true)
})

test("sidecarState falls back to the connection flag for an old daemon", () => {
  assert.equal(sidecarState({ connected: true }), "connected")
  assert.equal(sidecarState({ connected: false }), "unknown")
  assert.equal(sidecarState({ connected: false, sidecar: "up" }), "up")
})
