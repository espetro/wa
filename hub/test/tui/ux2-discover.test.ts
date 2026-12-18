// Discoverability: the footer names login/logout in the list and the transcript and the emoji
// picker in the composer, and the scrollable help lists both.

import assert from "node:assert/strict"
import { test } from "node:test"
import { fixtureOptions } from "./fixture.ts"
import { harness, settle } from "./harness.ts"

test("the list and transcript footers name L login/logout, even on an 80 column terminal", async () => {
  const h = await harness(fixtureOptions(), 80, 30)
  try {
    const footer = () => h.screen()[29] ?? ""
    assert.match(footer(), /L login\/logout/, "list pane")
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread")
    assert.match(footer(), /L login\/logout/, "transcript pane")
    assert.match(footer(), /c copy/)
    h.app.press("L")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.mode, "auth", "the hinted key opens the dialog")
    assert.match(h.screen().join("\n"), /Linked to WhatsApp/)
    assert.match(footer(), /o log out/)
    assert.doesNotMatch(footer(), /r qr/, "a linked account is not offered a QR")
  } finally {
    await h.close()
  }
})

test("the composer footer hints the :name emoji picker and the picker opens at two letters", async () => {
  const h = await harness({}, 100, 24)
  try {
    h.app.press("enter")
    await settle()
    h.app.press("i")
    h.app.settle()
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

test("the help dialog scrolls on a short terminal and lists login/logout and the emoji picker", async () => {
  const h = await harness(fixtureOptions(), 100, 20)
  try {
    h.app.press("?")
    h.app.settle()
    assert.equal(h.controller.state.mode, "help")
    assert.doesNotMatch(h.screen().join("\n"), /log in \/ log out/, "not on the first page of a short terminal")
    // The help list grows with every key the app adds, so the scroll is a
    // loop until the entry is in view rather than a fixed number of presses.
    for (let i = 0; i < 40 && !/L\s+log in \/ log out/.test(h.screen().join("\n")); i++) {
      h.app.press("j")
      h.app.settle()
    }
    assert.match(h.screen().join("\n"), /L\s+log in \/ log out/, "scrolling brings the auth entry into view")
    for (let i = 0; i < 40; i++) h.app.press("down")
    h.app.settle()
    const screen = h.screen().join("\n")
    assert.match(screen, /:sm/, "scrolled to the emoji notes")
    assert.match(screen, /ctrl\+cmd\+space/)
    assert.match(h.screen()[19] ?? "", /scroll/)
  } finally {
    await h.close()
  }
})
