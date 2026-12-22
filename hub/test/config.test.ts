// The interaction mode resolution.

import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_MODE,
  INTERACTION_MODES,
  parseMode,
  modeMaySend,
  modeMayWrite,
  narrowMode,
  narrowestMode,
  resolveModes,
  modeFor,
  effectiveMode,
  type InteractionMode,
  type ModeSurface,
  type ModeConfig,
  type WaConfig,
} from "../src/config.ts"

test("INTERACTION_MODES are r and rw", () => {
  assert.deepEqual(INTERACTION_MODES, ["r", "rw"])
})

test("DEFAULT_MODE is r", () => {
  assert.equal(DEFAULT_MODE, "r")
})

test("parseMode accepts r synonyms", () => {
  for (const v of ["r", "read", "readonly", "read-only", "READ", "Read-Only"]) {
    assert.equal(parseMode(v), "r", v)
  }
})

test("parseMode accepts rw synonyms", () => {
  for (const v of ["rw", "read-write", "readwrite", "RW", "Read-Write"]) {
    assert.equal(parseMode(v), "rw", v)
  }
})

test("parseMode rejects unknown", () => {
  assert.equal(parseMode("x"), null)
  assert.equal(parseMode(""), null)
  assert.equal(parseMode(123), null)
  assert.equal(parseMode(null), null)
})

test("modeMaySend returns true for rw", () => {
  assert.equal(modeMaySend("rw"), true)
})

test("modeMaySend returns false for r", () => {
  assert.equal(modeMaySend("r"), false)
})

test("modeMayWrite returns true for both", () => {
  assert.equal(modeMayWrite("r"), true)
  assert.equal(modeMayWrite("rw"), true)
})

test("narrowMode picks r over rw", () => {
  assert.equal(narrowMode("r", "rw"), "r")
  assert.equal(narrowMode("rw", "r"), "r")
  assert.equal(narrowMode("rw", "rw"), "rw")
  assert.equal(narrowMode("r", "r"), "r")
})

test("narrowestMode returns rw for empty list", () => {
  assert.equal(narrowestMode([]), "rw")
})

test("narrowestMode returns r when any is r", () => {
  assert.equal(narrowestMode(["rw", "rw", "r"]), "r")
})

test("resolveModes: device falls back to r", () => {
  const m = resolveModes({}, {})
  assert.equal(m.device, "r")
  assert.equal(m.tui, "r")
  assert.equal(m.cli, "r")
  assert.equal(m.mcp, "r")
})

test("resolveModes: env WA_MODE sets all", () => {
  const m = resolveModes({}, { WA_MODE: "rw" })
  assert.deepEqual(m, { device: "rw", tui: "rw", cli: "rw", mcp: "rw" })
})

test("resolveModes: per-surface env overrides device", () => {
  const m = resolveModes({}, { WA_MODE: "rw", WA_MODE_CLI: "r" })
  assert.deepEqual(m, { device: "rw", tui: "rw", cli: "r", mcp: "rw" })
})

test("resolveModes: file device is default for unnamed surfaces", () => {
  const m = resolveModes({ mode: { device: "rw" } }, {})
  assert.deepEqual(m, { device: "rw", tui: "rw", cli: "rw", mcp: "rw" })
})

test("resolveModes: file per-surface overrides device", () => {
  const m = resolveModes({ mode: { device: "rw", cli: "r" } }, {})
  assert.deepEqual(m, { device: "rw", tui: "rw", cli: "r", mcp: "rw" })
})

test("resolveModes: env overrides file", () => {
  const m = resolveModes({ mode: { device: "rw" } }, { WA_MODE: "r" })
  assert.deepEqual(m, { device: "r", tui: "r", cli: "r", mcp: "r" })
})

test("modeFor returns the surface mode", () => {
  const m = { device: "rw", tui: "rw", cli: "r", mcp: "r" }
  for (const s of ["device", "tui", "cli", "mcp"] as ModeSurface[]) {
    assert.equal(modeFor(m, s), m[s], s)
  }
})

test("effectiveMode: agent is always r", () => {
  const m = { device: "rw", tui: "rw", cli: "rw", mcp: "rw" }
  for (const s of ["tui", "cli", "mcp"] as ModeSurface[]) {
    assert.equal(effectiveMode(m, s, false), "r", s)
  }
})

test("effectiveMode: human with device r is r", () => {
  const m = { device: "r", tui: "rw", cli: "rw", mcp: "rw" }
  for (const s of ["tui", "cli", "mcp"] as ModeSurface[]) {
    assert.equal(effectiveMode(m, s, true), "r", s)
  }
})

test("effectiveMode: human with device rw and surface rw is rw", () => {
  const m = { device: "rw", tui: "rw", cli: "rw", mcp: "rw" }
  for (const s of ["tui", "cli", "mcp"] as ModeSurface[]) {
    assert.equal(effectiveMode(m, s, true), "rw", s)
  }
})

test("effectiveMode: human with device rw and surface r is r", () => {
  const m = { device: "rw", tui: "r", cli: "rw", mcp: "rw" }
  assert.equal(effectiveMode(m, "tui", true), "r")
  assert.equal(effectiveMode(m, "cli", true), "rw")
})
