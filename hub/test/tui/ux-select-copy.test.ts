import assert from "node:assert/strict"
import { test } from "node:test"
import { fixtureOptions } from "./fixture.ts"
import { harness, settle } from "./harness.ts"

test("v selects messages, space marks, y copies only those in WhatsApp Web format", async () => {
  const h = await harness({}, 120, 24)
  try {
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "p_1")
    h.app.press("v")
    assert.equal(h.controller.state.select.active, true)
    assert.equal(h.controller.state.select.cursor, "m2", "cursor starts on the last visible message")
    h.app.press("k")
    assert.equal(h.controller.state.select.cursor, "m1")
    h.app.press("space")
    assert.deepEqual(h.controller.state.select.marked, ["m1"])
    assert.ok(h.screen().some((line) => line.includes("▌✓")), "cursor and mark gutter drawn")
    assert.ok((h.screen()[23] ?? "").includes("space mark"))
    h.app.press("y")
    h.app.settle()
    const copied = h.app.copied()
    assert.equal(copied.length, 1)
    const only = copied[0] ?? ""
    assert.match(only, /^\[\d\d:\d\d, \d+\/\d+\/\d{4}\] Ana: hi$/, "one message, WhatsApp Web layout, no other message")
    assert.ok(!only.includes("see you monday"))
    assert.equal(h.controller.state.lastCopied, only)
    assert.equal(h.controller.state.select.active, false)
    assert.ok(h.screen().join("\n").includes("1 message copied"))
  } finally {
    await h.close()
  }
})

test("y without marks copies the message under the cursor, several marks keep transcript order, escape cancels", async () => {
  const h = await harness({}, 120, 24)
  try {
    h.app.press("enter")
    await settle()
    h.app.press("v")
    h.app.press("y")
    assert.match(h.app.copied()[0] ?? "", /you: see you monday$/)
    h.app.press("v")
    h.app.press("space")
    h.app.press("k")
    h.app.press("space")
    h.app.press("y")
    const both = (h.app.copied()[1] ?? "").split("\n")
    assert.equal(both.length, 2)
    assert.ok(both[0]?.includes("Ana: hi") && both[1]?.includes("see you monday"))
    h.app.press("v")
    h.app.press("space")
    h.app.press("escape")
    assert.equal(h.controller.state.select.active, false)
    assert.equal(h.app.copied().length, 2, "cancelling copies nothing")
  } finally {
    await h.close()
  }
})

test("the cursor scrolls the long fixture thread and Y copies only the chat name", async () => {
  const h = await harness(fixtureOptions(), 120, 24)
  const nativeWrites: string[] = []
  try {
    h.app.press("Y")
    assert.equal(h.app.copied().at(-1), "Sample Team".length > 0 ? h.controller.state.chats.find((c) => c.id === h.controller.state.highlighted)?.name : "")
    h.app.press("enter")
    await settle()
    h.app.press("v")
    for (let i = 0; i < 12; i++) h.app.press("k")
    h.app.settle()
    const cursor = h.controller.state.select.cursor
    const cursorRow = h.screen().findIndex((line) => line.includes("▌"))
    assert.ok(cursorRow > 0, "the cursor message stays in view while moving up")
    h.app.press("escape")
    h.app.press("Y")
    assert.equal(h.app.copied().at(-1), "Sample Team", "no message text, just the name")
    assert.ok(cursor !== "")
    void nativeWrites
  } finally {
    await h.close()
  }
})
