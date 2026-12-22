// Whether the sidecar may send.
//
// The sidecar is the network layer: it sends when the hub tells it to, and
// the hub only tells it to when the resolved device mode is `rw`. The device
// mode is configured in $XDG_CONFIG_HOME/wa/config.json and can be overridden
// by WA_MODE_DEVICE or WA_MODE environment variables.

import assert from "node:assert/strict"
import { test } from "node:test"
import { allowSendArg, sidecarAllowSend } from "../../src/sidecar/allowsend.ts"

test("explicit WA_SIDECAR_ALLOW_SEND=1 turns sending on", () => {
  assert.equal(sidecarAllowSend({ WA_SIDECAR_ALLOW_SEND: "1" }), true)
})

test("explicit WA_SIDECAR_ALLOW_SEND=0 turns sending off", () => {
  assert.equal(sidecarAllowSend({ WA_SIDECAR_ALLOW_SEND: "0" }), false)
})

test("explicit WA_SIDECAR_ALLOW_SEND=off turns sending off", () => {
  assert.equal(sidecarAllowSend({ WA_SIDECAR_ALLOW_SEND: "off" }), false)
})

test("explicit WA_SIDECAR_ALLOW_SEND=on turns sending on", () => {
  assert.equal(sidecarAllowSend({ WA_SIDECAR_ALLOW_SEND: "on" }), true)
})

test("an unknown value does not turn sending off by accident", () => {
  assert.equal(sidecarAllowSend({ WA_SIDECAR_ALLOW_SEND: "maybe" }), false)
})

test("when unset and device mode is rw, sending is on", () => {
  // WA_MODE_DEVICE=rw sets the device mode to rw
  assert.equal(sidecarAllowSend({ WA_MODE_DEVICE: "rw" }), true)
})

test("when unset and device mode is r, sending is off", () => {
  assert.equal(sidecarAllowSend({ WA_MODE_DEVICE: "r" }), false)
})

test("when unset and no device mode, default r means off", () => {
  assert.equal(sidecarAllowSend({}), false)
})

test("explicit WA_SIDECAR_ALLOW_SEND overrides device mode", () => {
  // WA_SIDECAR_ALLOW_SEND=1 wins over WA_MODE_DEVICE=r
  assert.equal(sidecarAllowSend({ WA_MODE_DEVICE: "r", WA_SIDECAR_ALLOW_SEND: "1" }), true)
  // WA_SIDECAR_ALLOW_SEND=0 wins over WA_MODE_DEVICE=rw
  assert.equal(sidecarAllowSend({ WA_MODE_DEVICE: "rw", WA_SIDECAR_ALLOW_SEND: "0" }), false)
})

test("the sidecar gets --allow-send when device mode is rw", () => {
  assert.deepEqual(allowSendArg({ WA_MODE_DEVICE: "rw" }), ["--allow-send"])
})

test("the sidecar gets no --allow-send when device mode is r", () => {
  assert.deepEqual(allowSendArg({ WA_MODE_DEVICE: "r" }), [])
})
