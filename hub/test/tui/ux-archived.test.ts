import assert from "node:assert/strict"
import { test } from "node:test"
import { fixtureOptions } from "./fixture.ts"
import { harness, palette, settle } from "./harness.ts"

/** Presses down until the chat list cursor names `value` (a chat id or a §section§). */
function pressDownTo(h: Awaited<ReturnType<typeof harness>>, value: string): void {
  for (let step = 0; step < 20 && h.controller.state.highlighted !== value; step++) {
    h.app.press("down")
    h.app.settle()
  }
  assert.equal(h.controller.state.highlighted, value, `the cursor reaches ${value}`)
}

test("archived chats sit in a collapsible Archived section at the bottom", async () => {
  const h = await harness(fixtureOptions(), 120, 30)
  try {
    const text = () => h.screen().join("\n")
    assert.ok(text().includes("Archived"), "the Archived section header shows")
    assert.ok(text().includes("Archived Hikers"), "the archived chat lists under it")
    assert.ok(
      text().indexOf("Archived Hikers") > text().indexOf("Sample Team"),
      "the Archived section is at the bottom",
    )
    assert.ok(!text().includes("active / archived chats"), "there is no archived toggle anymore")

    // Fold the section: its chats hide, the header stays.
    pressDownTo(h, "§archived§")
    h.app.press("enter")
    h.app.settle()
    assert.ok(!text().includes("Archived Hikers"), "a folded section hides its chats")
    assert.ok(text().includes("Archived"), "the folded header stays")

    // Unfold it again.
    h.app.press("enter")
    h.app.settle()
    assert.ok(text().includes("Archived Hikers"), "unfolding shows the chats again")
  } finally {
    await h.close()
  }
})

test("archiving a chat moves it into the Archived section and back", async () => {
  const h = await harness(fixtureOptions(), 120, 30)
  try {
    const text = () => h.screen().join("\n")
    pressDownTo(h, "c_ana")
    await palette(h, "archive")
    const ana = h.controller.state.chats.find((chat) => chat.id === "c_ana")
    assert.equal(ana?.archived, true, "the chat is archived")
    assert.ok(text().includes("Archived Hikers") && text().includes("Ana Fixture"), "both archived chats show")

    // The archived chat is a row of the Archived section now: archive it again to unarchive.
    pressDownTo(h, "c_ana")
    await palette(h, "archive")
    assert.equal(h.controller.state.chats.find((chat) => chat.id === "c_ana")?.archived, false, "archiving again unarchives")
    assert.ok(text().includes("Sample Team"), "the active list is back")
  } finally {
    await h.close()
  }
})

test("no Archived section shows when nothing is archived", async () => {
  const h = await harness(
    {
      chats: [
        { chat: "c_one", name: "Only Active", group: false, unread: 0, mentioned: false, pinned: false, archived: false, lastTime: 0, preview: "" },
      ],
    },
    120,
    24,
  )
  try {
    const lines = h.screen().join("\n")
    assert.ok(lines.includes("Only Active"))
    assert.ok(!lines.includes("Archived"), "no archived chats, no Archived section")
  } finally {
    await h.close()
  }
})
