// Dev tool: preview the real wa TUI in a browser, against SYNTHETIC fixture data only.
//
//   node scripts/tui-web.ts [--port 5273] [--cols 120] [--rows 36] [--lang es] [--health ready|cycle|<state>] [--now <ms>] [--fixture default|hostile|empty]
//   env: WA_PREVIEW_PORT, WA_PREVIEW_COLS, WA_PREVIEW_ROWS, WA_LANG, WA_PREVIEW_HEALTH, WA_PREVIEW_NOW, WA_PREVIEW_FIXTURE
//   GET /health?state=<state> switches the fake client health live (see docs/PREVIEW.md)
//
// The TUI runs inside createTestApp (as test/tui/tui.test.ts does) against the tests' fake hub on a
// throwaway unix socket in a temp dir, seeded by test/tui/fixture.ts. The styled cell grid is
// streamed to a plain HTML page over SSE; keys, clicks and the wheel come back as terminal bytes.
//
// It never touches the live hub: it does not import src/cli/paths.ts or hubclient.ts, it passes the
// fake socket and token to the TUI explicitly, and it removes every WA_ socket/token/state variable
// from the environment before the TUI is created. Nothing ships in the binary.

import * as http from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTestApp } from "tui"
import { createTui } from "../src/tui/main.ts"
import { HEALTH_STATES, type HealthState } from "../src/health.ts"
import { TUI_TOKEN, startFakeHubExt } from "../test/tui/fake-hub-ext.ts"
import { emptyFixtureOptions, fixtureOptions, hostileFixtureOptions } from "../test/tui/fixture.ts"

const FIXTURES: Record<string, (nowMs?: number) => ReturnType<typeof fixtureOptions>> = {
  default: fixtureOptions,
  hostile: hostileFixtureOptions,
  empty: emptyFixtureOptions,
}

// Structural guard: nothing live can be reached through the environment, even if it is set.
for (const key of Object.keys(process.env)) {
  if (key === "WA_SOCKET" || key === "WA_TOKEN" || key.startsWith("WA_HUB") || key === "XDG_RUNTIME_DIR" || key === "XDG_STATE_HOME") {
    delete process.env[key]
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

const PORT = int(arg("port") ?? process.env["WA_PREVIEW_PORT"], 5273, 1, 65535)
let COLS = int(arg("cols") ?? process.env["WA_PREVIEW_COLS"], 120, 20, 400)
let ROWS = int(arg("rows") ?? process.env["WA_PREVIEW_ROWS"], 36, 4, 200)
const LANG = arg("lang")
const HEALTH_ARG = arg("health") ?? process.env["WA_PREVIEW_HEALTH"] ?? "ready"
const NOW_ARG = arg("now") ?? process.env["WA_PREVIEW_NOW"]
const FIXTURE_NOW = NOW_ARG !== undefined ? Number(NOW_ARG) : undefined
if (FIXTURE_NOW !== undefined && !Number.isFinite(FIXTURE_NOW)) {
  process.stderr.write(`unknown --now ${NOW_ARG}\n`)
  process.exit(2)
}
const FIXTURE_NAME = arg("fixture") ?? process.env["WA_PREVIEW_FIXTURE"] ?? "default"
const fixtureFor = FIXTURES[FIXTURE_NAME]
if (!fixtureFor) {
  process.stderr.write(`unknown --fixture ${FIXTURE_NAME}; use ${Object.keys(FIXTURES).join(", ")}\n`)
  process.exit(2)
}
const isState = (v: string | null | undefined): v is HealthState => HEALTH_STATES.includes(v as HealthState)
if (HEALTH_ARG !== "cycle" && !isState(HEALTH_ARG)) {
  process.stderr.write(`unknown --health ${HEALTH_ARG}; use cycle or one of ${HEALTH_STATES.join(", ")}\n`)
  process.exit(2)
}
// Grid cells that are not plain ASCII are sent as CELL + width digit + text + CELL_END, so the page can pin the
// whole cell (a base plus its combining marks) to its column width.
const CELL = "\uE000"
const CELL_END = "\uE002"

const hub = await startFakeHubExt({ ...fixtureFor(FIXTURE_NOW), health: isState(HEALTH_ARG) ? HEALTH_ARG : "ready" })
// The MRU file is the one piece of TUI state on disk; the preview keeps it in a throwaway dir.
const previewDir = mkdtempSync(join(tmpdir(), "wa-preview-"))
const controller = createTui({ locale: LANG, socket: hub.path, token: TUI_TOKEN, healthPollMs: 500, mruPath: join(previewDir, "tui-mru.json") })
const app = createTestApp({
  columns: COLS,
  rows: ROWS,
  mouse: { motion: false },
  surfaces: false,
  view: (frame) => controller.view(frame),
  keys: (key) => controller.keys(key, () => {}),
})
await controller.start()
await new Promise((resolve) => setTimeout(resolve, 200))
app.settle()

// --- cell grid -> styled runs ------------------------------------------------

const XTERM = (() => {
  // The 16 base colors use a readable dark-theme palette (pure xterm blue is unreadable on the page).
  const base = [0x1e2127, 0xe06c75, 0x98c379, 0xe5c07b, 0x61afef, 0xc678dd, 0x56b6c2, 0xc9d1d9, 0x5c6370, 0xff7b86, 0xb1e18b, 0xf0d28a, 0x7cc4ff, 0xd78cf0, 0x6fd2de, 0xffffff]
  const t = base.map((n) => "#" + n.toString(16).padStart(6, "0"))
  const levels = [0, 95, 135, 175, 215, 255]
  for (const r of levels) for (const g of levels) for (const b of levels) t.push("#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join(""))
  for (let i = 0; i < 24; i++) {
    const g = (8 + i * 10).toString(16).padStart(2, "0")
    t.push("#" + g + g + g)
  }
  return t
})()

const PAGE_BG = "#0b0e14"
const PAGE_FG = "#c9d1d9"

function cssColor(c: unknown): string | null {
  if (typeof c === "number" && c >= 0 && c < 256) return XTERM[c]!
  if (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)) return c
  return null
}

function serialize() {
  const rows: { text: string; style: string }[][] = []
  for (let y = 0; y < ROWS; y++) {
    const runs: { text: string; style: string }[] = []
    let cur = ""
    let curStyle = ""
    const flush = () => {
      if (cur !== "") runs.push({ text: cur, style: curStyle })
      cur = ""
    }
    let unit: { start: number; text: string; width: number } | null = null
    for (let x = 0; x < COLS; x++) {
      const c = app.cell(x, y)
      if (c.text === "") continue // right half of a wide glyph
      let fg = cssColor(c.fg)
      let bg = cssColor(c.bg)
      // Inverse swaps the colors; a side left on the terminal default swaps to the page's own colors,
      // otherwise the Listbox highlight (inverse on defaults) would be invisible in the preview.
      if (c.inverse) [fg, bg] = [bg ?? PAGE_BG, fg ?? PAGE_FG]
      const style =
        (fg ? "color:" + fg + ";" : "") +
        (bg ? "background:" + bg + ";" : "") +
        (c.bold ? "font-weight:700;" : "") +
        (c.dim ? "opacity:.55;" : "") +
        (c.italic ? "font-style:italic;" : "") +
        (c.underline ? "text-decoration:underline;" : "") +
        (c.strikethrough ? "text-decoration:line-through;" : "")
      if (style !== curStyle) {
        flush()
        curStyle = style
        unit = null
      }
      if (/^[\x20-\x7e]*$/.test(c.text)) {
        cur += c.text
        unit = null
        continue
      }
      const width = x + 1 < COLS && app.cell(x + 1, y).text === "" ? 2 : 1
      if (unit && /^\p{M}/u.test(c.text)) {
        // A spacing vowel sign (Devanagari ि, ा) takes its own cell in the grid; the page draws it with its
        // base so the browser can place it, in a box as wide as both cells together.
        cur = cur.slice(0, unit.start)
        unit.text += c.text
        unit.width += width
      } else {
        unit = { start: cur.length, text: c.text, width }
      }
      cur += CELL + unit.width + unit.text + CELL_END
    }
    flush()
    rows.push(runs)
  }
  return { cols: COLS, rows: ROWS, locale: controller.state.i18n.locale, grid: rows, clipboard: controller.state.lastCopied, copies: app.copied().length }
}

// --- http + sse ----------------------------------------------------------------

const PAGE = `<!doctype html><meta charset="utf-8"><title>wa tui preview (fixture data)</title>
<style>
  html,body{margin:0;height:100%;background:#0b0e14;color:#c9d1d9;overflow:hidden}
  #wrap{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
  #screen{font:14px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;user-select:none;cursor:text;outline:none}
  .row{height:1.25em;overflow:hidden}
  .row span{white-space:pre}
  #wrap{bottom:20px}
  i{display:inline-block;overflow:hidden;vertical-align:top;font-style:normal;white-space:pre}
  #hint{position:fixed;left:8px;bottom:3px;font:11px ui-monospace,monospace;opacity:.5}
</style>
<div id="wrap"><div id="screen"></div></div>
<textarea id="ime" aria-label="text input" autocomplete="off" autocapitalize="off" spellcheck="false" style="position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;resize:none"></textarea>
<div id="hint">wa tui preview, synthetic fixture data. Click to focus; keys go to the app.</div>
<script>
const screen = document.getElementById("screen");
const e1 = (s) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
// \uE000 starts a non-ASCII grid cell: a width digit, then the cell's text up to \uE002. The cell is pinned to its
// column width so a font that measures it differently cannot shift the columns, and a base character and its
// combining marks stay in one box so the browser can shape them together.
function esc(s) {
  let out = "", i = 0;
  while (i < s.length) {
    if (s[i] === "\uE000") {
      const end = s.indexOf("\uE002", i);
      out += '<i style="width:' + s[i + 1] + 'ch">' + e1(s.slice(i + 2, end)) + "</i>";
      i = end + 1;
    } else { out += e1(s[i]); i++; }
  }
  return out;
}
function render(g) {
  let html = "";
  for (const line of g.grid) {
    html += '<div class="row">';
    for (const r of line) html += '<span style="' + r.style + '">' + esc(r.text) + "</span>";
    html += "</div>";
  }
  screen.innerHTML = html;
  document.getElementById("hint").textContent = g.copies
    ? "clipboard (" + g.copies + " copies, last): " + g.clipboard.split(String.fromCharCode(10)).join(" ⏎ ")
    : "wa tui preview, synthetic fixture data. Click to focus; keys go to the app.";
  screen.dataset.clipboard = g.clipboard;
  screen.dataset.cols = g.cols; screen.dataset.rows = g.rows; screen.dataset.locale = g.locale;
}
// One request at a time, in order: concurrent POSTs would reach the app out of order.
let chain = Promise.resolve();
function post(url, body) { chain = chain.then(() => fetch(url, { method: "POST", body: JSON.stringify(body) })).catch(() => {}); return chain; }
const es = new EventSource("/events");
es.onmessage = (e) => render(JSON.parse(e.data));
const SPECIAL = {
  Enter: "\\r", Backspace: "\\x7f", Tab: "\\t", Escape: "\\x1b",
  Delete: "\\x1b[3~", Insert: "\\x1b[2~",
};
// CSI arrows, Home and End carry the xterm modifier parameter: 1 + shift + 2 alt + 4 ctrl, as
// "ESC [ 1 ; m A". PageUp and PageDown put it after the number: "ESC [ 5 ; m ~".
const CSI_LETTER = { ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F" };
const CSI_TILDE = { PageUp: 5, PageDown: 6 };
function modParam(ev) { return 1 + (ev.shiftKey ? 1 : 0) + (ev.altKey ? 2 : 0) + (ev.ctrlKey ? 4 : 0); }
function bytesFor(ev) {
  const k = ev.key;
  if (k === "Tab" && ev.shiftKey) return "\\x1b[Z";
  const m = modParam(ev);
  if (CSI_LETTER[k]) return m > 1 ? "\\x1b[1;" + m + CSI_LETTER[k] : "\\x1b[" + CSI_LETTER[k];
  if (CSI_TILDE[k]) return m > 1 ? "\\x1b[" + CSI_TILDE[k] + ";" + m + "~" : "\\x1b[" + CSI_TILDE[k] + "~";
  if (SPECIAL[k]) return SPECIAL[k];
  if (k.length === 1) {
    if (ev.ctrlKey && /[a-z]/i.test(k)) return String.fromCharCode(k.toLowerCase().charCodeAt(0) - 96);
    return (ev.altKey ? "\\x1b" : "") + k;
  }
  return null;
}
document.addEventListener("keydown", (ev) => {
  if (ev.metaKey || ev.isComposing || ev.key === "Process" || ev.key === "Dead") return;
  const b = bytesFor(ev);
  if (b !== null) { ev.preventDefault(); post("/input", { data: b }); }
});
// Text that never comes through keydown (the macOS emoji picker, IMEs, dictation, mobile
// keyboards) lands in this off-screen input, and is forwarded as plain text. Keys the keydown
// handler takes are prevented, so they never reach it twice.
const ime = document.getElementById("ime");
let composing = false;
function flushIme() { if (ime.value !== "") { post("/input", { data: ime.value }); ime.value = ""; } }
ime.addEventListener("compositionstart", () => { composing = true; });
ime.addEventListener("compositionend", () => { composing = false; flushIme(); });
ime.addEventListener("input", () => { if (!composing) flushIme(); });
document.addEventListener("paste", (ev) => { ev.preventDefault(); post("/input", { data: ev.clipboardData.getData("text") }); });
function cell(ev) {
  const row = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".row");
  const y = row ? [...screen.children].indexOf(row) : 0;
  const r = (row ?? screen).getBoundingClientRect();
  const charW = r.height / 1.25 * 0.6;
  return { x: Math.floor((ev.clientX - r.left) / charW), y };
}
screen.addEventListener("click", (ev) => post("/click", cell(ev)));
screen.addEventListener("wheel", (ev) => { ev.preventDefault(); post("/wheel", { ...cell(ev), dir: ev.deltaY > 0 ? "down" : "up" }); }, { passive: false });
screen.tabIndex = 0;
const focusIme = () => ime.focus({ preventScroll: true });
focusIme();
document.addEventListener("click", focusIme);
</script>`

const clients = new Set<http.ServerResponse>()
function push(): void {
  const body = "data: " + JSON.stringify(serialize()) + "\n\n"
  for (const res of clients) res.write(body)
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x")
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(PAGE)
    return
  }
  if (req.method === "GET" && url.pathname === "/health") {
    const wanted = url.searchParams.get("state")
    if (isState(wanted)) {
      hub.health = wanted
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ state: wanted }))
    } else {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown state", states: HEALTH_STATES }))
    }
    return
  }
  if (req.method === "GET" && url.pathname === "/favicon.ico") {
    res.writeHead(204).end()
    return
  }
  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    res.write(": ok\n\n")
    clients.add(res)
    push()
    req.on("close", () => clients.delete(res))
    return
  }
  if (req.method === "GET" && url.pathname === "/snapshot") {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ...serialize(), text: app.screen() }))
    return
  }
  if (req.method === "POST") {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      let msg: Record<string, unknown> = {}
      try {
        msg = JSON.parse(body || "{}")
      } catch {
        /* empty */
      }
      try {
        if (url.pathname === "/input") app.input(String(msg["data"] ?? ""))
        else if (url.pathname === "/press") app.press(String(msg["shortcut"] ?? ""))
        else if (url.pathname === "/click") app.click(Number(msg["x"]), Number(msg["y"]))
        else if (url.pathname === "/wheel") app.wheel(Number(msg["x"]), Number(msg["y"]), msg["dir"] === "up" ? "up" : "down")
        else if (url.pathname === "/resize") {
          COLS = int(String(msg["cols"]), COLS, 20, 400)
          ROWS = int(String(msg["rows"]), ROWS, 4, 200)
          app.resize(COLS, ROWS)
        } else if (url.pathname === "/drop") {
          hub.dropConnections()
        }
      } catch (e) {
        process.stderr.write("input error: " + String(e) + "\n")
      }
      app.settle()
      push()
      res.writeHead(204).end()
    })
    return
  }
  res.writeHead(404).end()
})

// The periodic repaint runTui does for the terminal, so ages and state stay fresh.
let cycleAt = 0
const tick = setInterval(() => {
  if (HEALTH_ARG === "cycle" && ++cycleAt % 6 === 0) hub.health = HEALTH_STATES[(HEALTH_STATES.indexOf(hub.health) + 1) % HEALTH_STATES.length] ?? "ready"
  app.frame.redraw()
  app.settle()
  push()
}, 1000)

async function shutdown(): Promise<void> {
  clearInterval(tick)
  controller.stop()
  await hub.close()
  server.close()
  process.exit(0)
}
process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())

server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write(`wa tui preview (fixture data only): http://127.0.0.1:${PORT}  ${COLS}x${ROWS}  locale ${controller.state.i18n.locale}\n`)
})
