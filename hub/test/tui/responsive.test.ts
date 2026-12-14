// Responsive layout: breakpoints are explicit and tested from tiny to very large screens.

import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestApp, type Frame } from "tui"
import {
  PAGE_MAX,
  SHORT_ROWS,
  TALL_ROWS,
  TINY_ROWS,
  WIDE_MIN,
  WIDE_PAGE_MIN,
  createTui,
  heightTier,
  layoutFor,
  widthTier,
} from "../../src/tui/main.ts"
import { TUI_TOKEN, startFakeHubExt } from "./fake-hub-ext.ts"

type Box = { x: number; y: number; columns: number; rows: number }
const inside = (box: Box, columns: number, rows: number) =>
  box.x >= 0 && box.y >= 0 && box.x + box.columns <= columns && box.y + box.rows <= rows

test("width and height tiers switch exactly at the documented breakpoints", () => {
  assert.equal(widthTier(WIDE_MIN - 1), "narrow")
  assert.equal(widthTier(WIDE_MIN), "normal")
  assert.equal(widthTier(WIDE_PAGE_MIN - 1), "normal")
  assert.equal(widthTier(WIDE_PAGE_MIN), "wide")
  assert.equal(heightTier(TINY_ROWS - 1), "tiny")
  assert.equal(heightTier(TINY_ROWS), "short")
  assert.equal(heightTier(SHORT_ROWS - 1), "short")
  assert.equal(heightTier(SHORT_ROWS), "regular")
  assert.equal(heightTier(TALL_ROWS - 1), "regular")
  assert.equal(heightTier(TALL_ROWS), "tall")
})

test("every layout fits the screen, never overlaps and gives the transcript the larger share", () => {
  for (const columns of [20, 40, 63, 64, 80, 99, 100, 120, 160, 200, 260]) {
    for (const rows of [4, 9, 10, 15, 16, 24, 29, 30, 50]) {
      for (const pane of ["list", "thread", "composer"] as const) {
        const layout = layoutFor(columns, rows, pane)
        const where = `${columns}x${rows} ${pane}`
        for (const box of [layout.status, layout.hints, layout.list, layout.main, layout.separator]) {
          if (box) assert.ok(inside(box, columns, rows), `${where} inside screen`)
        }
        if (layout.list && layout.main && layout.separator) {
          assert.ok(layout.list.x + layout.list.columns < layout.separator.x, `${where} gap before separator`)
          assert.ok(layout.separator.x < layout.main.x, `${where} separator before main`)
          assert.ok(layout.main.columns > layout.list.columns, `${where} transcript dominates`)
          assert.ok(layout.main.x + layout.main.columns <= Math.min(columns, PAGE_MAX + columns), where)
        }
        assert.ok(layout.composerMax >= 2, where)
      }
    }
  }
})

test("wide screens get margins and a very wide page is capped and centered", () => {
  const normal = layoutFor(80, 24, "list")
  const wide = layoutFor(140, 24, "list")
  assert.equal(normal.list?.x, 1)
  assert.equal(wide.list?.x, 2)
  const huge = layoutFor(300, 24, "list")
  assert.ok(huge.list && huge.main)
  const used = huge.main.x + huge.main.columns - huge.list.x
  assert.ok(used <= PAGE_MAX)
  assert.equal(huge.list.x, 300 - (huge.main.x + huge.main.columns), "margins are symmetric")
})

test("short screens are compact and tiny ones drop the status row", () => {
  assert.equal(layoutFor(100, 24, "list").composerMax, 6)
  assert.equal(layoutFor(100, 12, "list").composerMax, 2)
  assert.equal(layoutFor(100, 12, "list").status.rows, 1)
  assert.equal(layoutFor(100, 8, "list").status.rows, 0)
  const tall = layoutFor(100, 40, "list")
  assert.equal(tall.main?.y, 2, "a spacer row separates the status bar from the panes")
})

test("the app draws without errors from 20x4 to 260x60 and keeps the focused pane visible", async () => {
  const hub = await startFakeHubExt({})
  const controller = createTui({ locale: "en", socket: hub.path, token: TUI_TOKEN })
  try {
    const app = createTestApp({
      columns: 120,
      rows: 24,
      surfaces: false,
      view: (frame: Frame) => controller.view(frame),
      keys: (key) => controller.keys(key, () => {}),
    })
    await controller.start()
    app.settle()
    for (const [columns, rows] of [[20, 4], [40, 9], [50, 12], [63, 16], [64, 24], [100, 30], [160, 50], [260, 60]] as const) {
      app.resize(columns, rows)
      app.settle()
      const lines = app.screen()
      assert.equal(lines.length, rows, `${columns}x${rows}`)
      for (const line of lines) assert.ok([...line].length <= columns, `${columns}x${rows} no overflow`)
      if (columns >= WIDE_MIN && rows >= 12) assert.ok(lines.join("\n").includes("family-ppas"), `${columns}x${rows} list`)
    }
  } finally {
    controller.stop()
    await hub.close()
  }
})

test("footer hints drop from the end but always keep help", async () => {
  const { fitHints } = await import("../../src/tui/view.ts")
  const parts = ["enter open", "j move", "/ filter", "i compose", "? help"]
  assert.equal(fitHints(parts, 200), parts.join(" · "))
  const tight = fitHints(parts, 22)
  assert.ok(tight.endsWith("? help"), tight)
  assert.ok(tight.length <= 22)
  assert.equal(fitHints(parts, 6), "? help")
})
