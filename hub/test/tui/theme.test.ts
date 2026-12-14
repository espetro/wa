// The theme test: every rendered cell must use the terminal's default fg/bg or
// an ANSI palette index (0..255), never an RGB/truecolor style. NO_COLOR must
// leave no colors at all.

import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestApp, type Frame, type TestCell } from "tui"
import { createTui } from "../../src/tui/main.ts"
import { buildTheme, noColorRequested, shadeOf, shadeOfColorFgBg } from "../../src/tui/theme.ts"
import { TUI_TOKEN, startFakeHubExt } from "./fake-hub-ext.ts"

function assertNoRgb(cells: TestCell[], label: string): void {
  for (const cell of cells) {
    if (typeof cell.fg === "string") {
      assert.equal(cell.fg, "default", `${label}: fg must be default or a palette index, not ${cell.fg}`)
    } else {
      assert.ok(cell.fg >= 0 && cell.fg <= 255, `${label}: fg palette index ${cell.fg}`)
    }
    if (typeof cell.bg === "string") {
      assert.equal(cell.bg, "default", `${label}: bg must be default or a palette index, not ${cell.bg}`)
    } else {
      assert.ok(cell.bg >= 0 && cell.bg <= 255, `${label}: bg palette index ${cell.bg}`)
    }
  }
}

test("no rendered cell carries an RGB or truecolor style, in light, dark or NO_COLOR", async () => {
  const hub = await startFakeHubExt({
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "planner",
        text: "see you monday at 8",
        state: "pending",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
    errors: { send: { code: "denied", message: "rate limit: 12/min reached" } },
  })
  const previousNoColor = process.env.NO_COLOR
  try {
    for (const background of ["#1e1e1e", "#fafafa", undefined]) {
      const controller = createTui({ locale: "en", socket: hub.path, token: TUI_TOKEN })
      const app = createTestApp({
        columns: 120,
        rows: 24,
        background,
        surfaces: false,
        view: (frame: Frame) => controller.view(frame),
        keys: (key) => controller.keys(key, () => {}),
      })
      await controller.start()
      app.settle()
      for (let y = 0; y < app.frame.cells.rows; y++) {
        for (let x = 0; x < app.frame.cells.columns; x++) {
          assertNoRgb([app.cell(x, y)], `background=${background ?? "none"}`)
        }
      }
      controller.stop()
    }

    process.env.NO_COLOR = "1"
    const controller = createTui({ locale: "en", socket: hub.path, token: TUI_TOKEN })
    const app = createTestApp({
      columns: 120,
      rows: 24,
      background: "#fafafa",
      surfaces: false,
      view: (frame: Frame) => controller.view(frame),
      keys: (key) => controller.keys(key, () => {}),
    })
    await controller.start()
    app.settle()
    for (let y = 0; y < app.frame.cells.rows; y++) {
      for (let x = 0; x < app.frame.cells.columns; x++) {
        const cell = app.cell(x, y)
        assert.equal(cell.fg, "default", "NO_COLOR leaves the terminal's default fg")
        assert.equal(cell.bg, "default", "NO_COLOR leaves the terminal's default bg")
      }
    }
    controller.stop()
  } finally {
    if (previousNoColor === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = previousNoColor
    await hub.close()
  }
})

test("the theme uses ANSI indexes and default colors only", () => {
  for (const shade of ["light", "dark", "unknown"] as const) {
    for (const noColor of [false, true]) {
      const theme = buildTheme(shade, noColor)
      for (const [role, style] of Object.entries(theme)) {
        if (role === "surface") {
          assert.notEqual(style, "auto", "no auto surface: it would tint with RGB")
          continue
        }
        if (!style || typeof style !== "object") continue
        if (style.fg !== undefined && typeof style.fg === "number") {
          assert.ok(style.fg >= 0 && style.fg <= 255)
        } else if (style.fg !== undefined) {
          assert.equal(style.fg, "default")
        }
        if (style.bg !== undefined && typeof style.bg === "number") {
          assert.ok(style.bg >= 0 && style.bg <= 255)
        } else if (style.bg !== undefined) {
          assert.equal(style.bg, "default")
        }
      }
    }
  }
})

test("light and dark detection reads the terminal's background and COLORFGBG", () => {
  assert.equal(shadeOf("#ffffff"), "light")
  assert.equal(shadeOf("#101010"), "dark")
  assert.equal(shadeOf(null), "unknown")
  assert.equal(shadeOfColorFgBg("0;15"), "light")
  assert.equal(shadeOfColorFgBg("15;0"), "dark")
  assert.equal(noColorRequested({ NO_COLOR: "1" }), true)
  assert.equal(noColorRequested({ NO_COLOR: "" }), false)
  assert.equal(noColorRequested({}), false)
})
