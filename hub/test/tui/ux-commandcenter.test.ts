// The command center's sections, its MRU memory, the unread count config and
// the live locale switch.

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { harness, palette, settle } from "./harness.ts"

function findLine(lines: string[], needle: string): number {
  return lines.findIndex((line) => line.includes(needle))
}

test("the command center draws Suggested and Commands sections", async () => {
  const h = await harness()
  try {
    h.app.press("ctrl+k")
    h.app.settle()
    const lines = h.screen()
    const suggested = findLine(lines, "Suggested")
    const commands = findLine(lines, "Commands")
    assert.ok(suggested >= 0, "the Suggested header shows")
    assert.ok(commands > suggested, "the Commands header shows under it")
    // A curated command sits in Suggested before the Commands list starts.
    const filter = findLine(lines, "filter")
    assert.ok(filter > suggested && filter < commands, "a suggested command sits between the headers")
    h.app.press("escape")
    h.app.settle()
  } finally {
    await h.close()
  }
})

test("a run command lands in Suggested, most recent first, and persists", async () => {
  const h = await harness()
  try {
    await palette(h, "mark read")
    // Reopen: the command just run is the first Suggested row.
    h.app.press("ctrl+k")
    h.app.settle()
    const lines = h.screen()
    const suggested = findLine(lines, "Suggested")
    const commands = findLine(lines, "Commands")
    const markRead = findLine(lines, "mark read")
    assert.ok(suggested >= 0 && commands > suggested)
    assert.ok(markRead > suggested && markRead < commands, "the run command is suggested")
    // And it is not duplicated in the Commands section.
    const after = lines.slice(commands)
    assert.equal(after.some((line) => line.includes("mark read")), false, "no duplicate in Commands")
    h.app.press("escape")
    h.app.settle()
    // The file on disk carries it too.
    const raw = await import("node:fs").then((fs) => fs.readFileSync(join(h.dir, "tui-mru.json"), "utf8"))
    assert.ok(raw.includes('"mark_read"'), "the MRU file records the command")
  } finally {
    await h.close()
  }
})

test("list.unreadCount false hides the [n] badge but keeps the status dot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-tui-cfg-"))
  const configPath = join(dir, "config.json")
  const h = await harness({}, 120, 24, "en", { configPath, configPollMs: 30 })
  try {
    const before = h.screen().join("\n")
    assert.ok(before.includes("["), "unread badges show by default")
    writeFileSync(configPath, JSON.stringify({ list: { unreadCount: false } }))
    await settle()
    h.app.settle()
    const after = h.screen().join("\n")
    assert.equal(after.includes("[3]"), false, "the badge is gone")
    assert.ok(after.includes("·"), "the status dot stays")
  } finally {
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("editing the config locale switches the chrome without a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-tui-cfg-"))
  const configPath = join(dir, "config.json")
  const h = await harness({}, 120, 24, "", { configPath, configPollMs: 30 })
  try {
    assert.ok(h.screen().join("\n").includes("commands"), "English chrome at start")
    writeFileSync(configPath, JSON.stringify({ locale: "es" }))
    await settle()
    h.app.settle()
    const spanish = h.screen().join("\n")
    assert.ok(spanish.includes("comandos"), "the footer hint switched to Spanish")
    assert.equal(spanish.includes("commands"), false, "no English hint left")
    writeFileSync(configPath, JSON.stringify({ locale: "de" }))
    await settle()
    h.app.settle()
    const german = h.screen().join("\n")
    assert.ok(german.includes("Befehle"), "the footer hint switched to German")
  } finally {
    await h.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
