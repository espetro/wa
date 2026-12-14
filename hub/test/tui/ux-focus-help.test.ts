// Pane focus indication and the `?` help keymap, per pane.

import assert from "node:assert/strict"
import { test } from "node:test"
import { harness, settle } from "./harness.ts"

/** The cell at the first column of a pane's title row: the accent bar when the pane is focused. */
function titleRow(lines: string[], needle: string): number {
  return lines.findIndex((line) => line.includes(needle))
}

test("the focused pane's title is an accent bar with a mark, others are dim, in every focus state", async () => {
  const h = await harness({}, 120, 24)
  try {
    const check = (focused: "list" | "thread" | "composer") => {
      h.app.settle()
      assert.equal(h.controller.state.pane, focused)
      const lines = h.screen()
      const listRow = 1 + titleRow(lines.slice(1), "chats")
      const marks = lines.filter((line) => line.includes("▶"))
      assert.equal(marks.length, 1, `exactly one pane carries the focus mark (${focused})`)
      const markLine = marks[0] ?? ""
      if (focused === "list") assert.ok(markLine.includes("chats"))
      if (focused === "thread") assert.ok(markLine.includes("family-ppas"))
      if (focused === "composer") assert.ok(markLine.includes("compose"))
      // The mark's cell is the accent (inverse, primary) when focused.
      const y = lines.indexOf(markLine)
      const x = markLine.indexOf("▶")
      const cell = h.app.cell(x, y)
      assert.equal(cell.inverse, true, "the focused title is a solid bar")
      assert.equal(cell.fg, 6, "in the ANSI accent (cyan), no RGB")
      assert.equal(cell.bold, true)
      // Unfocused pane titles are dim.
      if (focused !== "list") {
        const c = h.app.cell(2, listRow)
        assert.equal(c.dim, true, "unfocused title is dim")
        assert.equal(c.inverse, false)
      }
    }
    check("list")
    h.app.press("enter")
    await settle()
    check("thread")
    h.app.press("tab")
    check("composer")
    h.app.press("escape")
    check("thread")
    // Mouse focus lands on the same indicator.
    const at = h.app.find("compose")!
    h.app.click(at.x + 3, at.y + 1)
    check("composer")
    h.app.press("shift+tab")
    check("thread")
  } finally {
    await h.close()
  }
})

test("focus indication also holds in the narrow single-pane layout", async () => {
  const h = await harness({}, 50, 16)
  try {
    assert.ok(h.screen().some((line) => line.includes("▶ chats")))
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.ok(h.screen().some((line) => line.includes("▶ family-ppas") || line.includes("▶ boss")))
  } finally {
    await h.close()
  }
})

test("? opens help from the list and the transcript, including right after enter and escape", async () => {
  const seqs: string[][] = [["?"], ["enter", "?"], ["enter", "i", "escape", "?"], ["enter", "i", "h", "i", "enter", "escape", "?"], ["enter", "enter", "?"], ["/", "escape", "?"]]
  for (const seq of seqs) {
    const h = await harness()
    try {
      for (const key of seq.slice(0, -1)) {
        h.app.press(key)
        await settle()
        h.app.settle()
      }
      h.app.press("?")
      h.app.settle()
      assert.equal(h.controller.state.mode, "help", `? opens help after ${JSON.stringify(seq)}`)
      h.app.press("?")
      h.app.settle()
      assert.equal(h.controller.state.mode, "normal", "? closes it again")
    } finally {
      await h.close()
    }
  }
})

test("in the composer ? is text, and ctrl+g or f1 open help without eating the draft", async () => {
  const h = await harness()
  try {
    h.app.press("enter")
    await settle()
    h.app.press("i")
    h.app.settle()
    h.app.type("why?")
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
    assert.equal(h.controller.state.composer, "why?", "? typed as a character")
    h.app.press("ctrl+g")
    h.app.settle()
    assert.equal(h.controller.state.mode, "help", "ctrl+g opens help from the composer")
    assert.ok(h.screen().join("\n").includes("wa keys"))
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
    assert.equal(h.controller.state.pane, "composer")
    assert.equal(h.controller.state.composer, "why?")
    h.app.press("f1")
    h.app.settle()
    assert.equal(h.controller.state.mode, "help", "f1 opens help from the composer")
    // The footer in the composer names a key that works there, not `?`.
    h.app.press("escape")
    h.app.settle()
    const footer = h.screen()[23] ?? ""
    assert.ok(footer.includes("ctrl+g help"), footer)
  } finally {
    await h.close()
  }
})

test("in the list filter ? is text and ctrl+g opens help", async () => {
  const h = await harness()
  try {
    h.app.press("/")
    h.app.settle()
    h.app.type("?")
    h.app.settle()
    assert.equal(h.controller.state.mode, "filter")
    assert.equal(h.controller.state.filter, "?")
    h.app.press("ctrl+g")
    h.app.settle()
    assert.equal(h.controller.state.mode, "help")
  } finally {
    await h.close()
  }
})
