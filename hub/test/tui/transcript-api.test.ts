// The transcript's ScrollArea handle keeps tui's full API shape (no extra `wrapped` slot,
// which would force scriptc to copy the object on assignment), and footer pane hints read
// the real `next_pane` action so key remaps show up.

import assert from "node:assert/strict"
import { test } from "node:test"
import { ScrollArea, createTestApp } from "tui"
import type { TranscriptScrollApi } from "../../src/tui/main.ts"
import { buildKeymap } from "../../src/tui/keymap.ts"
import { hintParts } from "../../src/tui/view.ts"
import { fixtureOptions } from "./fixture.ts"
import { harness, settle } from "./harness.ts"

const UP = "\x1b[A"
const DOWN = "\x1b[B"

test("TranscriptScrollApi matches the full ScrollArea API without adding slots", () => {
  let api: TranscriptScrollApi | null = null
  const app = createTestApp({
    columns: 30,
    rows: 6,
    surfaces: false,
    view: (frame) => {
      ScrollArea.Root(
        frame,
        { id: "probe", x: 0, y: 0, columns: 20, rows: 3, lines: ["one", "two", "three", "four", "five"] },
        (area) => {
          api = area.api
          ScrollArea.Viewport(area, { x: 0, y: 0, columns: 20, rows: 3 })
        },
      )
    },
  })
  app.settle()
  assert.ok(api)
  const handle: TranscriptScrollApi = api
  assert.deepEqual(Object.keys(handle), [
    "total",
    "offset",
    "scrollTo",
    "scrollToEnd",
    "scrollToStart",
    "isAtStart",
    "isAtEnd",
    "scroll",
    "wheel",
  ])
  assert.equal("wrapped" in handle, false)
  assert.equal(handle.total(), 5)
  assert.equal(handle.isAtStart(), true)
  assert.equal(handle.isAtEnd(), false)
})

test("footer pane hint resolves the next_pane action binding, including remaps", () => {
  const defaults = buildKeymap()
  assert.deepEqual(hintParts(defaults, [["next_pane", "pane"]]), ["tab pane"])
  const remapped = buildKeymap({ keys: { next_pane: "ctrl+o" } })
  assert.deepEqual(hintParts(remapped, [["next_pane", "pane"]]), ["ctrl+o pane"])
})

test("plain Up and Down move the transcript cursor and marker without scrolling the viewport", async () => {
  const h = await harness(fixtureOptions(1800000000000), 120, 30)
  try {
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "c_team")
    assert.equal(h.controller.state.select.cursor, "c_team-m46")
    const startScreen = h.screen()
    const startMarker = startScreen.findIndex((line) => line.includes("◀"))
    assert.ok(startMarker > 0)

    h.app.press("k")
    h.app.settle()
    assert.equal(h.controller.state.select.cursor, "c_team-m45")
    assert.ok(h.screen().findIndex((line) => line.includes("◀")) > 0)

    h.app.input(UP)
    h.app.settle()
    assert.equal(h.controller.state.select.cursor, "c_team-m44")
    const afterUp = h.screen()
    const upMarker = afterUp.findIndex((line) => line.includes("◀"))
    assert.ok(upMarker > 0 && upMarker < startMarker, "the cursor marker moved up in place")
    assert.ok(afterUp.some((line) => line.includes("no rush (40)")), "the viewport did not scroll away from the newest rows")

    h.app.input(DOWN)
    h.app.settle()
    assert.equal(h.controller.state.select.cursor, "c_team-m45")
    assert.ok(h.screen().some((line) => line.includes("no rush (40)")))
  } finally {
    await h.close()
  }
})
