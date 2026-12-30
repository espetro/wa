import assert from "node:assert/strict"
import { test } from "node:test"
import { harness, palette, settle } from "./harness.ts"

// The auth dialog opens from the command center: the L key is gone.

test("log in / log out on a hub without auth methods says so and opens nothing", async () => {
  const h = await harness({}, 120, 40)
  try {
    await palette(h, "login")
    assert.equal(h.controller.state.mode, "normal")
    assert.ok(h.screen().join("\n").includes("cannot link or unlink yet"))
  } finally {
    await h.close()
  }
})

test("log out is confirmed, then login shows a half-block QR that links itself and a pairing code", async () => {
  const h = await harness({ auth: { state: "linked", autoLinkMs: 1500 } }, 120, 44)
  try {
    await palette(h, "login")
    assert.equal(h.controller.state.mode, "auth")
    assert.ok(h.screen().join("\n").includes("Linked to WhatsApp +00 000 000 000"))
    h.app.press("o")
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("Log out?"))
    h.app.press("n")
    h.app.settle()
    assert.ok(!h.hub.requests.some((r) => r.method === "auth.logout"), "n keeps the link")
    h.app.press("o")
    h.app.press("y")
    await settle()
    h.app.settle()
    assert.equal(h.hub.auth.state, "unlinked")
    assert.ok(h.screen().join("\n").includes("Not linked"))
    h.app.press("r")
    await settle()
    h.app.settle()
    const screen = h.screen()
    assert.ok(screen.join("\n").includes("Scan with WhatsApp"))
    assert.ok(screen.some((line) => line.includes("▀")), "the QR is drawn as half blocks")
    const y = screen.findIndex((line) => line.includes("▀"))
    const cell = h.app.cell(screen[y]!.indexOf("▀"), y)
    assert.ok(cell.fg === 0 || cell.fg === 7, "ANSI palette only")
    assert.ok(cell.bg === 0 || cell.bg === 7)
    h.app.press("c")
    await settle()
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("FAKE-1234"), "pairing code shown")
    h.app.press("r")
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 3200))
    h.app.settle()
    assert.equal(h.controller.state.auth.info?.state, "linked", "the poll notices the fake linking itself")
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
  } finally {
    await h.close()
  }
})
