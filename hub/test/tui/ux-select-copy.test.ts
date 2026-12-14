// Copying messages: an always-visible cursor (`◀` and a gutter bar), Shift+Up/Down to extend a range,
// `c` to copy the selection or the current message, `v` as the fallback for terminals that cannot
// send Shift+arrow, and `Y` for the chat name.

import assert from "node:assert/strict"
import { test } from "node:test"
import { fixtureOptions } from "./fixture.ts"
import { harness, settle } from "./harness.ts"

const SHIFT_UP = "\x1b[1;2A"
const SHIFT_DOWN = "\x1b[1;2B"
const UP = "\x1b[A"
const DOWN = "\x1b[B"

async function openFirst(h: Awaited<ReturnType<typeof harness>>): Promise<void> {
  h.app.press("enter")
  await settle()
  h.app.settle()
}

test("the transcript always shows a cursor marker on the newest message, and the footer offers c copy", async () => {
  const h = await harness({}, 120, 24)
  try {
    await openFirst(h)
    assert.equal(h.controller.state.selectedChat, "p_1")
    assert.equal(h.controller.state.select.cursor, "m2", "the cursor starts on the newest message")
    const marked = h.screen().filter((line) => line.includes("◀"))
    assert.equal(marked.length, 1, "one cursor arrow on screen")
    assert.ok(marked[0]?.includes("you"), "the arrow is on the header row of the newest message")
    assert.ok((h.screen()[23] ?? "").includes("c copy"), "the footer lists the copy key")
    assert.ok((h.screen()[23] ?? "").includes("shift+down select"), "and the multi-select chord")
    h.app.input(UP)
    h.app.settle()
    assert.equal(h.controller.state.select.cursor, "m1", "ArrowUp moves the cursor to the previous message")
    assert.equal(h.screen().filter((line) => line.includes("◀")).length, 1)
    h.app.input(DOWN)
    h.app.settle()
    assert.equal(h.controller.state.select.cursor, "m2")
  } finally {
    await h.close()
  }
})

test("c copies the message under the cursor when nothing is selected, in WhatsApp Web format", async () => {
  const h = await harness({}, 120, 24)
  try {
    await openFirst(h)
    h.app.press("k")
    h.app.press("c")
    h.app.settle()
    assert.equal(h.app.copied().length, 1)
    const only = h.app.copied()[0] ?? ""
    assert.match(only, /^\[\d\d:\d\d, \d+\/\d+\/\d{4}\] Ana: hi$/)
    assert.ok(!only.includes("see you monday"))
    assert.equal(h.controller.state.lastCopied, only)
    assert.ok(h.screen().join("\n").includes("1 message copied"))
  } finally {
    await h.close()
  }
})

test("Shift+Up extends a selection over several messages and c copies exactly those, in order", async () => {
  const h = await harness(fixtureOptions(), 120, 30)
  try {
    await openFirst(h)
    const list = h.controller.state.messages[h.controller.state.selectedChat] ?? []
    assert.ok(list.length >= 5)
    h.app.input(UP) // plain arrow: move to the second newest
    h.app.input(SHIFT_UP)
    h.app.input(SHIFT_UP)
    h.app.settle()
    const want = list.slice(-4, -1).map((msg) => msg.id)
    assert.equal(h.controller.state.select.count, 3, "three messages selected")
    assert.equal(h.controller.state.select.cursor, want[0])
    assert.ok((h.screen()[29] ?? "").includes("c copy 3"), "the footer counts the selection")
    h.app.press("c")
    h.app.settle()
    const copied = (h.app.copied().at(-1) ?? "").split("\n")
    assert.equal(copied.length, 3)
    list.slice(-4, -1).forEach((msg, i) => assert.ok(copied[i]?.endsWith(msg.text), `line ${i} is ${msg.text}`))
    assert.equal(h.controller.state.select.count, 0, "copying clears the selection")
    assert.ok(h.screen().join("\n").includes("3 messages copied"))
  } finally {
    await h.close()
  }
})

test("Shift+Down shrinks the range back, a plain arrow clears it, and escape clears before leaving the pane", async () => {
  const h = await harness(fixtureOptions(), 120, 30)
  try {
    await openFirst(h)
    h.app.input(UP)
    h.app.input(SHIFT_UP)
    h.app.input(SHIFT_UP)
    h.app.settle()
    assert.equal(h.controller.state.select.count, 3)
    h.app.input(SHIFT_DOWN)
    h.app.settle()
    assert.equal(h.controller.state.select.count, 2)
    h.app.input(UP)
    h.app.settle()
    assert.equal(h.controller.state.select.count, 0, "a plain move drops the range")
    h.app.input(SHIFT_UP)
    h.app.settle()
    assert.equal(h.controller.state.select.count, 2)
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.select.count, 0)
    assert.equal(h.controller.state.pane, "thread", "the first escape only clears the selection")
    h.app.press("escape")
    assert.equal(h.controller.state.pane, "list")
    assert.equal(h.app.copied().length, 0, "nothing was copied")
  } finally {
    await h.close()
  }
})

test("v is the fallback: j and k extend a range, space marks single messages, y still copies", async () => {
  const h = await harness({}, 120, 24)
  try {
    await openFirst(h)
    h.app.press("v")
    h.app.press("k")
    h.app.settle()
    assert.equal(h.controller.state.select.count, 2)
    h.app.press("y")
    const both = (h.app.copied()[0] ?? "").split("\n")
    assert.equal(both.length, 2)
    assert.ok(both[0]?.includes("Ana: hi") && both[1]?.includes("see you monday"))
    h.app.press("k")
    h.app.press("space")
    h.app.press("j")
    h.app.press("space")
    h.app.settle()
    assert.deepEqual(h.controller.state.select.marked, ["m1", "m2"])
    h.app.press("c")
    assert.equal((h.app.copied()[1] ?? "").split("\n").length, 2)
  } finally {
    await h.close()
  }
})

test("keeping the cursor on a long thread scrolls it into view; Y copies only the chat name", async () => {
  const h = await harness(fixtureOptions(), 120, 24)
  try {
    h.app.press("Y")
    assert.equal(h.app.copied().at(-1), h.controller.state.chats.find((c) => c.id === h.controller.state.highlighted)?.name)
    await openFirst(h)
    for (let i = 0; i < 12; i++) h.app.input(UP)
    h.app.settle()
    const cursorRow = h.screen().findIndex((line) => line.includes("◀"))
    assert.ok(cursorRow > 0, "the cursor message stays in view while moving up")
    h.app.press("escape")
    h.app.press("Y")
    assert.equal(h.app.copied().at(-1), "Sample Team", "no message text, just the name")
  } finally {
    await h.close()
  }
})
