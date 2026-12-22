// Whether the sidecar may send.
//
// The sidecar is the network layer: it sends when the hub tells it to, and
// the hub only tells it to when the resolved interaction mode is `rw`. The
// device mode is configured in $XDG_CONFIG_HOME/wa/config.json and can be
// overridden by WA_MODE_DEVICE or WA_MODE environment variables.
//
// Every case here runs against an isolated XDG_CONFIG_HOME, so the config
// file of the machine running the tests is never read and never written.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { allowSendArg, sidecarAllowSend } from "../../src/sidecar/allowsend.ts"

/** An empty config home: no config file, so the defaults decide. */
function emptyEnv(
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "wa-allowsend-"))
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  return { XDG_CONFIG_HOME: dir, ...extra }
}

/** A config home holding a config file with the given mode block. */
function envWithConfig(
  mode: Record<string, string>,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "wa-allowsend-"))
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "wa"), { recursive: true })
  writeFileSync(join(dir, "wa", "config.json"), JSON.stringify({ mode }))
  return { XDG_CONFIG_HOME: dir, ...extra }
}

test("explicit WA_SIDECAR_ALLOW_SEND=1 turns sending on", () => {
  assert.equal(sidecarAllowSend(emptyEnv({ WA_SIDECAR_ALLOW_SEND: "1" })), true)
})

test("explicit WA_SIDECAR_ALLOW_SEND=0 turns sending off", () => {
  assert.equal(sidecarAllowSend(emptyEnv({ WA_SIDECAR_ALLOW_SEND: "0" })), false)
})

test("explicit WA_SIDECAR_ALLOW_SEND=off turns sending off", () => {
  assert.equal(sidecarAllowSend(emptyEnv({ WA_SIDECAR_ALLOW_SEND: "off" })), false)
})

test("explicit WA_SIDECAR_ALLOW_SEND=on turns sending on", () => {
  assert.equal(sidecarAllowSend(emptyEnv({ WA_SIDECAR_ALLOW_SEND: "on" })), true)
})

test("an unknown value does not turn sending off by accident", () => {
  assert.equal(sidecarAllowSend(emptyEnv({ WA_SIDECAR_ALLOW_SEND: "maybe" })), false)
})

test("when unset and device mode is rw, sending is on", () => {
  // WA_MODE_DEVICE=rw sets the device mode to rw
  assert.equal(sidecarAllowSend(emptyEnv({ WA_MODE_DEVICE: "rw" })), true)
})

test("when unset and device mode is r, sending is off", () => {
  assert.equal(sidecarAllowSend(emptyEnv({ WA_MODE_DEVICE: "r" })), false)
})

test("when unset and no device mode, default r means off", () => {
  assert.equal(sidecarAllowSend(emptyEnv()), false)
})

test("explicit WA_SIDECAR_ALLOW_SEND overrides device mode", () => {
  // WA_SIDECAR_ALLOW_SEND=1 wins over WA_MODE_DEVICE=r
  assert.equal(
    sidecarAllowSend(emptyEnv({ WA_MODE_DEVICE: "r", WA_SIDECAR_ALLOW_SEND: "1" })),
    true,
  )
  // WA_SIDECAR_ALLOW_SEND=0 wins over WA_MODE_DEVICE=rw
  assert.equal(
    sidecarAllowSend(emptyEnv({ WA_MODE_DEVICE: "rw", WA_SIDECAR_ALLOW_SEND: "0" })),
    false,
  )
})

test("the sidecar gets --allow-send when device mode is rw", () => {
  assert.deepEqual(allowSendArg(emptyEnv({ WA_MODE_DEVICE: "rw" })), ["--allow-send"])
})

test("the sidecar gets no --allow-send when device mode is r", () => {
  assert.deepEqual(allowSendArg(emptyEnv({ WA_MODE_DEVICE: "r" })), [])
})

test("the config file decides the device mode, not only the environment", () => {
  // This is the case that broke: the device mode lives in the config file, and
  // the sidecar had to read it to learn that it may send.
  assert.equal(sidecarAllowSend(envWithConfig({ device: "rw" })), true)
})

test("a config file with device mode r keeps the sidecar read-only", () => {
  assert.equal(sidecarAllowSend(envWithConfig({ device: "r" })), false)
})

test("a config file with a surface mode does not change the device mode", () => {
  // The TUI may be rw while the device stays r: the device mode is what
  // decides whether the network layer may send at all.
  assert.equal(sidecarAllowSend(envWithConfig({ tui: "rw", cli: "rw" })), false)
})

test("the environment overrides the config file for the device mode", () => {
  assert.equal(sidecarAllowSend(envWithConfig({ device: "r" }, { WA_MODE_DEVICE: "rw" })), true)
  assert.equal(sidecarAllowSend(envWithConfig({ device: "rw" }, { WA_MODE_DEVICE: "r" })), false)
})

test("the sidecar gets --allow-send from the config file", () => {
  assert.deepEqual(allowSendArg(envWithConfig({ device: "rw" })), ["--allow-send"])
})

test("a malformed config file means the default, read-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-allowsend-"))
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "wa"), { recursive: true })
  writeFileSync(join(dir, "wa", "config.json"), "{ not json")
  assert.equal(sidecarAllowSend({ XDG_CONFIG_HOME: dir }), false)
})
