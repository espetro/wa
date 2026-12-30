// Playwright suite for the wterm e2e rig: the real `wa` binary runs in a PTY
// behind the bridge, renders in the browser through wterm, and the tests
// read the screen as DOM text and send real keystrokes and mouse events.
//
//   pnpm e2e                       (builds the page, starts the bridge, runs this)
//   WA_BIN=... pnpm e2e            (point at a different wa binary)
//   E2E_PORT=5401 pnpm e2e         (different bridge port)
//
// Every page gets its own isolated wa: fresh HOME/XDG/WA_* env, its own hub
// daemon and sidecar, all stopped when the websocket closes.

import { test } from "node:test"
import assert from "node:assert/strict"
import { chromium, type Browser, type Page } from "playwright"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import WebSocket from "ws"

const here = fileURLToPath(new URL(".", import.meta.url))
const hubDir = join(here, "..")
const PORT = Number(process.env.E2E_PORT ?? 5399)
const BASE = `http://127.0.0.1:${PORT}`
const WA_BIN = process.env.WA_BIN ?? join(hubDir, "..", "dist", "wa")

let bridge: ChildProcess | undefined
let browser: Browser | undefined
const sandboxPending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
let sandboxSeq = 0

let sandboxReady: Promise<WebSocket> | null = null

function sandboxSocket(): Promise<WebSocket> {
  sandboxReady ??= new Promise((resolvePromise, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/sandbox`)
    ws.on("open", () => resolvePromise(ws))
    ws.on("error", reject)
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as { id: number | null; result?: unknown; error?: string }
      if (msg.id === null) return
      const p = sandboxPending.get(msg.id)
      if (!p) return
      sandboxPending.delete(msg.id)
      if (msg.error !== undefined) p.reject(new Error(msg.error))
      else p.resolve(msg.result)
    })
  })
  return sandboxReady
}

/** One call against the shared sandbox emulator over the bridge's /sandbox ws. */
async function sandboxCall(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const ws = await sandboxSocket()
  const id = ++sandboxSeq
  return new Promise((resolvePromise, reject) => {
    sandboxPending.set(id, { resolve: resolvePromise, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function newWaPage(cols = 120, rows = 36, persona = "live"): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } })
  page.on("pageerror", (err) => console.error("[pageerror]", err))
  await page.goto(`${BASE}/?cols=${cols}&rows=${rows}&persona=${persona}`)
  // __waReady resolves after WASM init and the transport is wired; the PTY
  // spawn (daemon start + tui) continues behind it, so the screen polls.
  await page.evaluate(() => (window as unknown as { __waReady?: Promise<void> }).__waReady)
  await page.evaluate(() => (window as unknown as { __waTerm?: { focus(): void } }).__waTerm?.focus())
  return page
}

/** Visible screen text; wterm's DOM renderer keeps rows as real elements. */
function screenText(page: Page): Promise<string> {
  return page.evaluate(() => document.getElementById("terminal")?.innerText ?? "")
}

async function waitForText(page: Page, needle: string | RegExp, timeoutMs = 20000): Promise<string> {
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

/** Open the command center and run the command whose label contains `query`. */
async function runPaletteCommand(page: Page, query: string): Promise<void> {
  await page.keyboard.press("Control+k")
  await page.waitForTimeout(400)
  await page.keyboard.type(query, { delay: 40 })
  await page.waitForTimeout(300)
  await page.keyboard.press("Enter")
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
  const deadline = Date.now() + 15000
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

test("the compiled TUI renders and answers keys", async () => {
  const page = await newWaPage()
  // Fresh isolated state: the status bar reports the real link state.
  const text = await waitForText(page, /wa (not linked|connecting)/i)
  assert.match(text, /All Chats/)

  // ctrl+k opens the command center; the palette lists real commands.
  await page.keyboard.press("Control+k")
  const palette = await waitForText(page, /Command center|type to search/i, 10000)
  assert.match(palette, /Command center|type to search/i)
  await page.keyboard.press("Escape")
  await page.close()
})

test("the auth dialog pairs: QR renders for scanning", async () => {
  // The QR needs the room a bigger grid gives it.
  const page = await newWaPage(160, 50)
  // Wide layouts drop the pane title; the empty-list chrome is stable.
  await waitForText(page, /no chats|0 chats/i, 30000)

  await runPaletteCommand(page, "login")
  // The dialog polls auth.state; "Not linked" is the fresh-session answer.
  await waitForText(page, /Not linked\. Press r|Scan with WhatsApp/i, 25000)

  // r starts the QR pairing session; the sidecar emits real QR frames. The
  // instruction line appears before the blocks do, so wait for the blocks.
  await page.keyboard.press("r")
  const deadline = Date.now() + 30000
  let blocks = 0
  while (Date.now() < deadline) {
    const qr = await screenText(page)
    blocks = (qr.match(/[▀▄█]/g) ?? []).length
    if (blocks > 200) break
    await new Promise((r) => setTimeout(r, 300))
  }
  assert.ok(blocks > 200, `expected a rendered QR, found ${blocks} block cells`)
  await page.close()
})

test("the mouse drives the palette: click picks, outside click closes", async () => {
  const page = await newWaPage()
  await waitForText(page, /All Chats/, 30000)

  await page.keyboard.press("Control+k")
  await waitForText(page, /Command center/i, 10000)

  // Click the Filter command row, then Enter runs it: the filter input opens.
  await page
    .locator("#terminal")
    .getByText("Filter the chat list", { exact: false })
    .first()
    .click()
  await page.waitForTimeout(400)
  await page.keyboard.press("Enter")
  const filtered = await waitForText(page, /filter chats/i, 10000)
  assert.match(filtered, /filter chats/i)
  await page.keyboard.press("Escape")
  await page.waitForTimeout(300)

  // Reopen and click outside the panel: the palette closes.
  await page.keyboard.press("Control+k")
  await waitForText(page, /Command center/i, 10000)
  await page.mouse.click(15, 15)
  const deadline = Date.now() + 5000
  let closed = ""
  while (Date.now() < deadline) {
    closed = await screenText(page)
    if (!/Command center/.test(closed)) break
    await new Promise((r) => setTimeout(r, 200))
  }
  assert.doesNotMatch(closed, /Command center/)
  await page.close()
})

// ---------- seeded persona: the sandbox emulator serves a linked device ----------

test("seeded: the chat list renders the fixture and the device reads linked", async () => {
  await sandboxCall("sandbox.reset")
  const page = await newWaPage(120, 36, "seeded")
  const text = await waitForText(page, /Ana Ferreira/, 30000)
  // The emulator reports a linked, connected device: no "not linked" hint.
  assert.doesNotMatch(text, /wa not linked/i)
  assert.match(text, /Running Club|Family|Weekend Hikers/)
  await page.close()
})

test("seeded: open a chat, send a message, and an injected inbound arrives live", async () => {
  await sandboxCall("sandbox.reset")
  const page = await newWaPage(120, 36, "seeded")
  await waitForText(page, /Ana Ferreira/, 30000)

  // Ana is pinned first in the fixture; Enter opens her thread.
  await page.keyboard.press("Enter")
  const thread = await waitForText(page, /are we still on for saturday\?/i, 15000)
  assert.match(thread, /see you at the trailhead at 6/)

  // Tab moves thread -> composer; typing goes to the draft, Enter sends.
  await page.keyboard.press("Tab")
  await page.waitForTimeout(300)
  await page.keyboard.type("e2e says hi", { delay: 20 })
  await page.keyboard.press("Enter")
  await waitForText(page, /e2e says hi/, 15000)

  // An inbound message injected at the sidecar boundary arrives as a live
  // event and lands in the open transcript.
  await sandboxCall("sandbox.inject", {
    chat: "15550002222@s.whatsapp.net",
    sender: "15550002222@s.whatsapp.net",
    sender_name: "Ana",
    text: "got it, see you saturday",
  })
  await waitForText(page, /got it, see you saturday/, 15000)
  await page.close()
})

test("seeded: sandbox state is durable and resettable", async () => {
  await sandboxCall("sandbox.reset")
  // Mutate through the protocol surface, then read the state back.
  await sandboxCall("mark_read", { chat: "15550002222@s.whatsapp.net" })
  const chats = (await sandboxCall("chats")) as { chat: string; unread: number }[]
  const ana = chats.find((c) => c.chat === "15550002222@s.whatsapp.net")
  assert.equal(ana?.unread, 0)

  // A snapshot/restore pair rolls the mutation back.
  await sandboxCall("sandbox.snapshot")
  await sandboxCall("mark_unread", { chat: "15550002222@s.whatsapp.net" })
  await sandboxCall("sandbox.restore")
  const after = (await sandboxCall("chats")) as { chat: string; unread: number }[]
  assert.equal(after.find((c) => c.chat === "15550002222@s.whatsapp.net")?.unread, 0)

  // Reset returns the fixture: Ana is unread 2 again.
  await sandboxCall("sandbox.reset")
  const fresh = (await sandboxCall("chats")) as { chat: string; unread: number }[]
  assert.equal(fresh.find((c) => c.chat === "15550002222@s.whatsapp.net")?.unread, 2)
})
