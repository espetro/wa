// The accounts dialog in the TUI: the accounts, their state, and the switch
// between them.
//
// The state comes from the hub, not from the profiles file, and the switch
// writes the same default-account file the CLI writes.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { harness, palette, settle } from "./harness.ts"

/** An isolated config dir, so the switch writes nowhere near the real one. */
function isoConfig(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "wa-tui-accounts-"))
  mkdirSync(join(dir, "wa"), { recursive: true })
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = dir
  return {
    dir,
    cleanup: () => {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previous
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("the accounts command opens the dialog with the accounts and their state", async () => {
  const iso = isoConfig()
  const h = await harness({}, 120, 30)
  try {
    await palette(h, "accounts")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.mode, "accounts")
    const text = h.screen().join("\n")
    assert.ok(text.includes("accounts"), "the dialog has a title")
    assert.ok(text.includes("human"), "the human account is listed")
    assert.ok(text.includes("assistant"), "the agent account is listed")
    assert.ok(text.includes("human, may send"), "the role is named")
    assert.ok(text.includes("agent, may read and draft"), "the agent role is named")
    assert.ok(h.hub.requests.some((r) => r.method === "profiles.list"), "the hub served the accounts")
  } finally {
    await h.close()
    iso.cleanup()
  }
})

test("the accounts come from the hub, not from the profiles file", async () => {
  const iso = isoConfig()
  const h = await harness({ profiles: [{ name: "reader", readChats: ["*"], readWindowDays: null, readFields: ["text"], draftChats: [] }] }, 120, 30)
  try {
    await palette(h, "accounts")
    await settle()
    h.app.settle()
    const text = h.screen().join("\n")
    assert.ok(text.includes("reader"), "the hub's account is listed")
    assert.ok(!text.includes("assistant"), "the file's account is not")
  } finally {
    await h.close()
    iso.cleanup()
  }
})

test("enter switches the account and writes the file the CLI reads", async () => {
  const iso = isoConfig()
  const h = await harness({}, 120, 30)
  try {
    await palette(h, "accounts")
    await settle()
    h.app.settle()
    // The cursor starts on the current account (the human one); move it up to
    // the agent account.
    h.app.press("up")
    h.app.settle()
    h.app.press("enter")
    await settle()
    h.app.settle()
    const path = join(iso.dir, "wa", "default-account")
    assert.ok(existsSync(path), "the default account was written")
    assert.equal(readFileSync(path, "utf8").trim(), "assistant")
    assert.ok(h.screen().join("\n").includes("assistant"), "the accounts are still on screen")
  } finally {
    await h.close()
    iso.cleanup()
  }
})

test("escape closes the accounts dialog", async () => {
  const iso = isoConfig()
  const h = await harness({}, 120, 30)
  try {
    await palette(h, "accounts")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.mode, "accounts")
    h.app.press("escape")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
  } finally {
    await h.close()
    iso.cleanup()
  }
})

test("the accounts dialog is in the command center", async () => {
  const iso = isoConfig()
  const h = await harness({}, 120, 30)
  try {
    h.app.press("ctrl+k")
    h.app.settle()
    h.app.type("accounts")
    h.app.settle()
    const text = h.screen().join("\n")
    assert.ok(text.includes("The accounts and the one you act as"), "the palette names the command")
  } finally {
    await h.close()
    iso.cleanup()
  }
})
