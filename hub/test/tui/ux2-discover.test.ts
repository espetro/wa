// Discoverability: the footer names the command center in the list, the transcript and the
// composer, and the command center itself lists login/logout and the emoji notes.

import assert from "node:assert/strict"
import { test } from "node:test"
import { fixtureOptions } from "./fixture.ts"
import { harness, palette, settle } from "./harness.ts"

test("the footers name the command center and it opens the auth dialog, even on an 80 column terminal", async () => {
  const h = await harness(fixtureOptions(), 80, 30)
  try {
    const footer = () => h.screen()[29] ?? ""
    assert.match(footer(), /ctrl\+k commands/, "list pane")
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread")
    assert.match(footer(), /ctrl\+k commands/, "transcript pane")
    await palette(h, "log")
    assert.equal(h.controller.state.mode, "auth", "the command center opens the dialog")
    assert.match(h.screen().join("\n"), /Linked to WhatsApp/)
    assert.match(h.screen().join("\n"), /o log out/)
    assert.doesNotMatch(h.screen().join("\n"), /r qr/, "a linked account is not offered a QR")
  } finally {
    await h.close()
  }
})

test("the composer footer hints the :name emoji picker and the picker opens at two letters", async () => {
  const h = await harness({}, 100, 24)
  try {
    h.app.press("enter")
    await settle()
    h.app.press("tab")
    h.app.settle()
    assert.equal(h.controller.state.pane, "composer")
    assert.match(h.screen()[23] ?? "", /:name emoji/)
    h.app.type(":s")
    h.app.settle()
    assert.ok(!h.controller.state.emojiOpen, "one letter is too ambiguous to open it")
    h.app.type("m")
    h.app.settle()
    assert.ok(h.controller.state.emojiOpen)
    assert.match(h.screen().join("\n"), /:smile:/)
  } finally {
    await h.close()
  }
})

test("the command center lists login/logout and finds it by query on a short terminal", async () => {
  const h = await harness(fixtureOptions(), 100, 20)
  try {
    h.app.press("ctrl+k")
    h.app.settle()
    assert.equal(h.controller.state.mode, "commandCenter")
    h.app.type("log")
    h.app.settle()
    const screen = h.screen().join("\n")
    assert.match(screen, /Log in \/ log out/, "the auth command is listed")
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.mode, "auth", "enter runs the highlighted command")
    assert.match(h.screen().join("\n"), /Linked to WhatsApp/)
  } finally {
    await h.close()
  }
})
