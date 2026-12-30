import assert from "node:assert/strict"
import { test } from "node:test"
import { fixtureOptions } from "./fixture.ts"
import { harness, palette, settle } from "./harness.ts"

test("the command center toggles between active and archived chats", async () => {
  const h = await harness(fixtureOptions(), 120, 30)
  try {
    const text = () => h.screen().join("\n")
    assert.ok(!text().includes("Archived Hikers"), "archived chat hidden by default")
    await palette(h, "archived")
    assert.equal(h.controller.state.showArchived, true)
    assert.ok(text().includes("Archived Hikers"))
    assert.ok(!h.screen().some((line) => line.slice(0, 36).includes("Ana Fixture")), "active chats are not listed")
    assert.ok(text().includes("▶ archived"), "the list title says archived")
    assert.equal(h.controller.state.highlighted, "c_old")
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "c_old")
    assert.ok(text().includes("trail map attached"))
    h.app.press("escape")
    await palette(h, "archived")
    assert.equal(h.controller.state.showArchived, false)
    assert.ok(text().includes("Sample Team"))
    assert.ok(!text().includes("▶ archived"))
  } finally {
    await h.close()
  }
})

test("the command center lists the archived toggle and an empty archive says so", async () => {
  const h = await harness({}, 140, 24)
  try {
    h.app.press("ctrl+k")
    h.app.settle()
    h.app.type("archived")
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("active / archived chats"), "the palette names the command")
    h.app.press("escape")
    h.app.settle()
    await palette(h, "archived")
    assert.ok(h.screen().join("\n").includes("no archived chats"))
  } finally {
    await h.close()
  }
})
