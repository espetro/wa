// The command center's sections and the MRU memory behind Suggested.

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { commandCenterSections, type Command } from "../../src/tui/commandcenter.ts"
import { MRU_MAX, MRU_TTL_MS, loadMru, mruFresh, mruIds, mruRecord, saveMru } from "../../src/tui/mru.ts"
import { type ChatView, normalizeChat } from "../../src/tui/model.ts"
import { buildChatSections, chatRows } from "../../src/tui/chatlist.ts"

function command(action: string): Command {
  return { action, actionId: undefined, label: action, description: "", keywords: "", keys: "" }
}

const ALL = ["alpha", "beta", "gamma", "delta"].map(command)

test("an empty query splits the commands into suggested and commands", () => {
  const sections = commandCenterSections(ALL, "", ["gamma", "alpha"], ["beta"])
  assert.deepEqual(sections.map((s) => s.id), ["suggested", "commands"])
  // MRU order first, then the curated fill, capped at SUGGESTED_MAX.
  assert.deepEqual(sections[0]?.commands.map((c) => c.action), ["gamma", "alpha", "beta"])
  assert.deepEqual(sections[1]?.commands.map((c) => c.action), ["delta"])
})

test("a query collapses to one filtered commands section", () => {
  const sections = commandCenterSections(ALL, "alp", ["gamma"], [])
  assert.deepEqual(sections.map((s) => s.id), ["commands"])
  assert.deepEqual(sections[0]?.commands.map((c) => c.action), ["alpha"])
})

test("mru entries that are not commands are skipped, and nothing is suggested twice", () => {
  const sections = commandCenterSections(ALL, "", ["ghost", "alpha", "alpha"], [])
  assert.deepEqual(sections[0]?.commands.map((c) => c.action), ["alpha"])
  assert.equal(sections[1]?.commands.some((c) => c.action === "alpha"), false)
})

test("mruRecord moves a command to the front and dedupes it", () => {
  let entries = mruRecord([], "a", 1000)
  entries = mruRecord(entries, "b", 2000)
  entries = mruRecord(entries, "a", 3000)
  assert.deepEqual(mruIds(entries, 4000), ["a", "b"])
})

test("mruFresh drops entries past the TTL and caps the list", () => {
  const now = 10 * MRU_TTL_MS
  const stale = { id: "old", at: now - MRU_TTL_MS - 1 }
  const fresh = { id: "new", at: now - 1000 }
  assert.deepEqual(mruIds([stale, fresh], now), ["new"])
  const many = Array.from({ length: MRU_MAX + 5 }, (_, i) => ({ id: `c${i}`, at: i }))
  assert.equal(mruFresh(many, MRU_MAX + 5).length, MRU_MAX)
})

test("saveMru and loadMru round-trip through the state dir file", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-mru-"))
  try {
    const path = join(dir, "tui-mru.json")
    saveMru([{ id: "find", at: 123 }], path)
    assert.deepEqual(loadMru(path), [{ id: "find", at: 123 }])
    // A malformed file is an empty list, not a crash.
    writeFileSync(path, "not json {")
    assert.deepEqual(loadMru(path), [])
    assert.deepEqual(loadMru(join(dir, "missing.json")), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function chat(id: string, over: Record<string, unknown> = {}): ChatView {
  return normalizeChat({ chat: id, name: id, group: false, unread: 0, mentioned: false, pinned: false, archived: false, lastTime: 0, preview: "", ...over })
}

test("a community's chats hang on tree branches in the grouped layout", () => {
  const sections = buildChatSections(
    [
      chat("announcements", { group: true, communityJid: "comm@x" }),
      chat("general", { group: true, communityJid: "comm@x" }),
      chat("solo"),
    ],
    { pinnedMax: 3, collapsed: [] },
  )
  const rows = chatRows(sections, "grouped")
  const community = sections.find((s) => s.kind === "community")
  assert.ok(community)
  const children = rows.filter((row) => row.kind === "chat" && row.chat.communityJid === "comm@x")
  assert.deepEqual(children.map((row) => (row.kind === "chat" ? row.tree : "")), ["mid", "last"])
  const solo = rows.find((row) => row.kind === "chat" && row.chat.id === "solo")
  assert.equal(solo?.kind === "chat" ? solo.tree : "?", "none")
  // The flat layout has no headers and no branches.
  const flat = chatRows(sections, "flat")
  assert.ok(flat.every((row) => row.kind === "chat" && row.tree === "none"))
})
