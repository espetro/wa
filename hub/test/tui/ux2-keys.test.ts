// Arrow keys: the list, the transcript, the picker; modifier arrows arrive as distinct keys; and the
// web rig draws the Listbox highlight (inverse on default colors) so a moving selection is visible.

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { test } from "node:test"
import { createKeyReader } from "tui"
import { fixtureOptions } from "./fixture.ts"
import { harness } from "./harness.ts"

function chatOrder(h: Awaited<ReturnType<typeof harness>>): string[] {
  return h.controller.state.chats.filter((chat) => !chat.archived).map((chat) => chat.id)
}

test("arrow down and up (CSI and SS3) move the chat list highlight", async () => {
  const h = await harness(fixtureOptions(), 120, 30)
  try {
    const start = h.controller.state.highlighted
    for (const seq of ["\x1b[B", "\x1bOB"]) {
      const before = h.controller.state.highlighted
      h.app.input(seq)
      h.app.settle()
      assert.notEqual(h.controller.state.highlighted, before, `${JSON.stringify(seq)} moved the highlight`)
    }
    h.app.input("\x1b[A")
    h.app.settle()
    h.app.input("\x1bOA")
    h.app.settle()
    assert.equal(h.controller.state.highlighted, start, "two ups undo two downs")
    h.app.press("down")
    const viaDown = h.controller.state.highlighted
    h.app.press("up")
    h.app.input("\x1b[B")
    h.app.settle()
    assert.equal(h.controller.state.highlighted, viaDown, "arrow down lands where the down action does")
  } finally {
    await h.close()
  }
})

test("shift, alt and ctrl arrows are parsed as distinct keys with their modifier flags", () => {
  const read = (seq: string) => {
    const reader = createKeyReader()
    return reader.read(Buffer.from(seq))
  }
  const k = (seq: string) => {
    const key = read(seq)[0]
    return { name: key?.name, shift: key?.shift, alt: key?.alt, ctrl: key?.ctrl }
  }
  assert.deepEqual(k("\x1b[A"), { name: "up", shift: false, alt: false, ctrl: false })
  assert.deepEqual(k("\x1b[1;2A"), { name: "up", shift: true, alt: false, ctrl: false })
  assert.deepEqual(k("\x1b[1;2B"), { name: "down", shift: true, alt: false, ctrl: false })
  assert.deepEqual(k("\x1b[1;3A"), { name: "up", shift: false, alt: true, ctrl: false })
  assert.deepEqual(k("\x1b[1;5B"), { name: "down", shift: false, alt: false, ctrl: true })
  assert.deepEqual(k("\x1b[1;6B"), { name: "down", shift: true, alt: false, ctrl: true })
  assert.deepEqual(k("\x1b[5;2~"), { name: "pageup", shift: true, alt: false, ctrl: false })
})

test("the web rig draws the highlighted chat, so arrows visibly move it", async () => {
  const port = 20000 + Math.floor(Math.random() * 30000)
  const child = spawn(process.execPath, ["scripts/tui-web.ts", "--port", String(port), "--cols", "100", "--rows", "30"], { cwd: new URL("../..", import.meta.url), stdio: ["ignore", "pipe", "pipe"] })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("rig did not start")), 10000)
      child.stdout.on("data", (chunk: Buffer) => {
        if (String(chunk).includes("http://")) {
          clearTimeout(timer)
          resolve()
        }
      })
      child.on("exit", () => reject(new Error("rig exited")))
    })
    const base = `http://127.0.0.1:${port}`
    const highlighted = async (): Promise<string> => {
      const snap = (await (await fetch(`${base}/snapshot`)).json()) as { grid: { text: string; style: string }[][] }
      // The highlight is inverse on the default colors: the page's own colors, swapped.
      const rows = snap.grid.slice(3, 14).filter((runs) => runs.some((run) => /background:#c9d1d9/.test(run.style)))
      assert.equal(rows.length, 1, "exactly one highlighted chat row is drawn")
      return rows[0]!.map((run) => run.text).join("").trim().slice(0, 24)
    }
    const send = (data: string) => fetch(`${base}/input`, { method: "POST", body: JSON.stringify({ data }) })
    const first = await highlighted()
    await send("\x1b[B")
    const second = await highlighted()
    assert.notEqual(second, first, "arrow down moved the visible highlight")
    await send("\x1b[1;2B") // shift+down is a modifier sequence; the list still moves one row
    const third = await highlighted()
    assert.notEqual(third, second)
    await send("\x1b[A")
    assert.equal(await highlighted(), second)
  } finally {
    child.kill("SIGTERM")
  }
})
