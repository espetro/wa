import assert from "node:assert/strict"
import { test } from "node:test"
import { EMOJI, closedShortcode, emojiMatches, trailingQuery } from "../../src/tui/emoji.ts"
import { harness, settle } from "./harness.ts"

test("the shortcode table is compact and matches prefix first", () => {
  assert.ok(EMOJI.length >= 300)
  assert.equal(emojiMatches("smil")[0]?.name, "smile")
  assert.ok(emojiMatches("heart").some((e) => e.glyph === "❤️"))
  assert.equal(trailingQuery("see you at 12:30"), null, "times are not shortcodes")
  assert.deepEqual(trailingQuery("hi :sm"), { query: "sm", start: 3 })
  assert.equal(closedShortcode("ok :tada:")?.glyph, "🎉")
  assert.equal(closedShortcode("ok :nope_nope:"), null)
})

async function composer() {
  const h = await harness({}, 120, 24)
  h.app.press("enter")
  await settle()
  h.app.press("tab")
  h.app.settle()
  assert.equal(h.controller.state.pane, "composer")
  return h
}

test(":smi opens a picker, arrows pick, enter inserts the emoji instead of sending", async () => {
  const h = await composer()
  try {
    h.app.type("hello :smi")
    h.app.settle()
    const screen = h.screen().join("\n")
    assert.ok(screen.includes(":smile:") && screen.includes(":smiley:"), "suggestions are listed")
    assert.ok((h.screen()[23] ?? "").includes("↑↓ pick"))
    h.app.press("down")
    h.app.press("enter")
    h.app.settle()
    assert.equal(h.controller.state.composer, "hello 😃")
    assert.ok(!h.hub.requests.some((r) => r.method === "send"), "enter completed, nothing was sent")
    assert.ok(!h.screen().join("\n").includes(":smiley:"), "the picker closes")
    h.app.press("enter")
    await settle()
    assert.ok(h.hub.requests.some((r) => r.method === "send" && r.params.text === "hello 😃"), "next enter sends")
  } finally {
    await h.close()
  }
})

test("enter completes, escape dismisses the picker and keeps the text, a closed :tada: converts", async () => {
  const h = await composer()
  try {
    h.app.type(":fir")
    h.app.press("enter")
    h.app.settle()
    assert.equal(h.controller.state.composer, "🔥")
    h.app.type(" :hear")
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.pane, "composer", "escape only dismissed the picker")
    assert.equal(h.controller.state.composer, "🔥 :hear")
    assert.ok(!h.screen().join("\n").includes(":heart:"))
    h.app.type("t ")
    h.app.type(":tada:")
    h.app.settle()
    assert.ok(h.controller.state.composer.endsWith("🎉"), h.controller.state.composer)
  } finally {
    await h.close()
  }
})
