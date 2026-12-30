// Playwright smoke test for the wterm e2e rig: the real `wa` binary runs in a
// PTY behind the bridge, renders in the browser through wterm, and the test
// reads the screen through term.readText() — the same text a user sees.
//
//   pnpm e2e            (builds the page, starts the bridge, runs this file)
//   WA_BIN=... pnpm e2e (point at a different wa binary)

import { test } from "node:test"
import assert from "node:assert/strict"
import { chromium, type Page } from "playwright"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const here = fileURLToPath(new URL(".", import.meta.url))
const hubDir = join(here, "..")
const PORT = 5399
const BASE = `http://127.0.0.1:${PORT}`
const WA_BIN = process.env.WA_BIN ?? join(hubDir, "..", "dist", "wa")

let bridge: ChildProcess | undefined
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined

async function screenText(page: Page): Promise<string> {
  // The DOM renderer keeps the visible rows as real text; innerText never
  // aborts the way readText() does while output is still streaming.
  return page.evaluate(() => document.getElementById("terminal")?.innerText ?? "")
}

async function waitForText(page: Page, needle: string | RegExp, timeoutMs = 15000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let text = ""
  while (Date.now() < deadline) {
    text = await screenText(page)
    const hit = typeof needle === "string" ? text.includes(needle) : needle.test(text)
    if (hit) return text
    await new Promise((r) => setTimeout(r, 250))
  }
  assert.fail(`timed out waiting for ${String(needle)}; screen was:\n${text}`)
}

test.before(async () => {
  if (!existsSync(WA_BIN)) {
    throw new Error(`wa binary not found at ${WA_BIN}; build it (pnpm -C hub build:native) or set WA_BIN`)
  }
  bridge = spawn("node", [join(here, "bridge.ts"), "--wa", WA_BIN, "--port", String(PORT)], {
    cwd: hubDir,
    stdio: ["ignore", "pipe", "pipe"],
  })
  bridge.stderr?.on("data", (d) => process.stderr.write(d))
  // Wait for the bridge to accept connections.
  const deadline = Date.now() + 10000
  for (;;) {
    try {
      const res = await fetch(`${BASE}/`)
      if (res.ok) break
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error("bridge did not start")
    await new Promise((r) => setTimeout(r, 200))
  }
  browser = await chromium.launch()
})

test.after(async () => {
  await browser?.close()
  bridge?.kill()
})

test("wa renders in the browser and answers keys", async () => {
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
  page.on("console", (msg) => {
    if (msg.type() === "error") console.error("[page]", msg.text())
  })
  page.on("pageerror", (err) => console.error("[pageerror]", err))
  await page.goto(`${BASE}/?cols=120&rows=36`)
  await page.evaluate(() => (window as unknown as { __waReady?: Promise<void> }).__waReady)

  // The unpaired binary must draw its chrome: the chat list pane title is
  // stable whether it is still connecting or already showing the auth flow.
  const text = await waitForText(page, /All Chats|connecting/i)
  assert.ok(text.trim().length > 0, "terminal rendered nothing")

  // Keys reach the PTY: ctrl+k opens the command center in every wa surface.
  await page.evaluate(() => (window as unknown as { __waTerm?: { focus(): void } }).__waTerm?.focus())
  await page.keyboard.press("Control+k")
  const after = await waitForText(page, /Command center|type to search/i, 10000)
  assert.match(after, /Command center|type to search/i)

  await page.keyboard.press("Escape")
  await page.close()
})
