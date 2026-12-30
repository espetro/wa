// TUI grid comparison: drives the compiled wa binary in a PTY and the browser
// preview rig through the same fixture data, size, locale and key sequence,
// then diffs the two character grids cell by cell.
//
//   node scripts/tui-grid-diff.mjs [--binary dist/wa] [--cols 120] [--rows 30]
//     [--lang en] [--now 1800000000000] [--fixture default|hostile|empty]
//     [--list-down N] [--out DIR] [--ready <substring>] [--live]
//
// The terminal side runs scripts/release-diagnostics/fake-hub.ts (the same fake
// hub the release gate uses) unless --live is given, in which case WA_HUB_ADDR
// and WA_TOKEN come from the environment untouched. The preview side runs
// hub/scripts/tui-web.ts, which serves the styled cell grid over /snapshot.
// Both sides must serve identical fixture options: same --now, same size, same
// locale, same health state.
//
// Output: <out>/terminal-<step>.txt, <out>/preview-<step>.txt and diff.json
// hold the grids and the cell-by-cell divergence list.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join, resolve } from "node:path"
import { AnsiScreen, cellKind } from "./release-diagnostics/ansi-screen.mjs"
import { ACTIONS, startFakeHub, terminate } from "./release-diagnostics/native-tui.mjs"
import { ROOT, isolatedEnv, removeTree, sleep, tempDir } from "./release-diagnostics/common.mjs"

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
function int(value, fallback, min, max) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

const BINARY = resolve(arg("binary") ?? join(ROOT, "dist", "wa"))
const COLS = int(arg("cols"), 120, 20, 400)
const ROWS = int(arg("rows"), 30, 4, 200)
const LANG = arg("lang") ?? "en"
const NOW = arg("now") ?? "1800000000000"
const OUT = resolve(arg("out") ?? join(ROOT, ".release-evidence", "tui-grid-diff"))
const READY = arg("ready") ?? "enter open"
const LIVE = process.argv.includes("--live")
const FIXTURE = arg("fixture") ?? "default"
const LIST_DOWN = int(arg("list-down"), 0, 0, 500)
const RECONNECT = process.argv.includes("--reconnect")
const SETTLE_MS = int(arg("settle"), 200, 0, 5000)

if (!existsSync(BINARY)) {
  process.stderr.write(`binary ${BINARY} missing; build it with pnpm -C hub build:native\n`)
  process.exit(2)
}
mkdirSync(OUT, { recursive: true })

async function freePort() {
  const server = createServer()
  await new Promise((resolveListen, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolveListen)
  })
  const port = server.address().port
  await new Promise((resolveClose) => server.close(resolveClose))
  return port
}

// --- terminal side ---------------------------------------------------------

async function runTerminal(env, hub, ctlPath) {
  const tuiEnv = { ...env, WA_LANG: LANG }
  if (hub) {
    tuiEnv.WA_HUB_ADDR = hub.info.endpoint
    tuiEnv.WA_TOKEN = hub.info.token
    tuiEnv.WA_AUTOSTART = "0"
    tuiEnv.WA_FAKE_FIXTURE = FIXTURE
    if (ctlPath) tuiEnv.WA_FAKE_HUB_CTL = ctlPath
  }
  const driver = join(ROOT, "scripts", "release-diagnostics", "pty-driver.py")
  const child = spawn("/usr/bin/python3", [driver, BINARY, "tui"], { env: tuiEnv, stdio: ["pipe", "pipe", "pipe"] })
  const done = new Promise((resolveExit) => child.once("close", (code, signal) => resolveExit({ code, signal })))
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const screen = new AnsiScreen(COLS, ROWS)
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => screen.feed(chunk))
  const shots = []
  const snap = async (label, timeoutMs = 8000) => {
    const before = screen.frames.length
    const frame = await screen.next(before, (candidate) => candidate.lines.some((line) => line.includes(READY)), timeoutMs)
    await sleep(SETTLE_MS)
    const last = screen.frames.at(-1) ?? frame
    shots.push({ label, lines: last.lines, grid: last.grid })
    return last
  }
  await snap("initial")
  const steps = [...ACTIONS]
  if (LIST_DOWN > 0) steps.unshift({ label: `list-down-${LIST_DOWN}`, bytes: "\x1b[B".repeat(LIST_DOWN) })
  if (RECONNECT) {
    const openAt = steps.findIndex((action) => action.label === "open")
    steps.splice(openAt + 1, 0, { label: "reconnect", bytes: "", drop: true })
  }
  for (const action of steps) {
    const before = screen.frames.length
    if (action.drop) {
      if (ctlPath) writeFileSync(ctlPath, "drop")
      await sleep(SETTLE_MS * 6)
    } else {
      child.stdin.write(action.bytes)
    }
    const frame = await screen.next(before, () => true, LIST_DOWN > 0 && action.label.startsWith("list-down") ? 15000 : 5000).catch(() => screen.frames.at(-1))
    await sleep(SETTLE_MS)
    const last = screen.frames.at(-1) ?? frame
    shots.push({ label: action.label, lines: last.lines, grid: last.grid })
  }
  child.stdin.write("q")
  const exit = await Promise.race([done, sleep(5000).then(() => null)])
  if (exit === null) await terminate(child, "pty-driver.py")
  return { shots, stderr, exit }
}

// --- preview side ----------------------------------------------------------

const CELL = "\uE000"
const CELL_END = "\uE002"

function previewGrid(snapshot) {
  const grid = Array.from({ length: ROWS }, () => Array(COLS).fill(" "))
  snapshot.grid.forEach((runs, y) => {
    if (y >= ROWS) return
    let x = 0
    for (const run of runs) {
      const text = run.text
      let i = 0
      while (i < text.length && x < COLS) {
        if (text[i] === CELL) {
          const end = text.indexOf(CELL_END, i)
          if (end < 0) break
          const width = Number(text[i + 1])
          const cellText = text.slice(i + 2, end)
          grid[y][x] = cellText
          for (let k = 1; k < width && x + k < COLS; k++) grid[y][x + k] = ""
          x += width
          i = end + 1
        } else {
          const cp = text.codePointAt(i)
          const ch = String.fromCodePoint(cp)
          grid[y][x] = ch
          const w = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd) ? 2 : 1
          if (w === 2 && x + 1 < COLS) grid[y][x + 1] = ""
          x += w
          i += ch.length
        }
      }
    }
  })
  return grid
}

async function previewFetch(port, path, options = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, options)
  if (!res.ok) throw new Error(`${path} -> ${res.status}`)
  return res
}

async function runPreview(port) {
  const script = join(ROOT, "hub", "scripts", "tui-web.ts")
  const child = spawn(process.execPath, [script, "--port", String(port), "--cols", String(COLS), "--rows", String(ROWS), "--lang", LANG, "--now", NOW, "--health", "ready", "--fixture", FIXTURE], { stdio: ["ignore", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  await new Promise((resolveReady, reject) => {
    let buf = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      buf += chunk
      if (buf.includes("wa tui preview")) resolveReady()
    })
    child.once("exit", (code) => reject(new Error(`preview exited ${code}: ${stderr}`)))
    setTimeout(() => reject(new Error(`preview did not start: ${stderr}`)), 10000)
  })
  const snapshot = async () => {
    const res = await previewFetch(port, "/snapshot")
    return res.json()
  }
  const shots = []
  const snap = async (label) => {
    // The rig settles synchronously on input; the wait covers async hub reads.
    for (let attempt = 0; attempt < 40; attempt++) {
      const snap0 = await snapshot()
      if (snap0.text.some((line) => line.includes(READY))) break
      await sleep(100)
    }
    await sleep(SETTLE_MS)
    const snap0 = await snapshot()
    const grid = previewGrid(snap0)
    shots.push({ label, lines: snap0.text, grid })
    return snap0
  }
  await snap("initial")
  const steps = [...ACTIONS]
  if (LIST_DOWN > 0) steps.unshift({ label: `list-down-${LIST_DOWN}`, bytes: "\x1b[B".repeat(LIST_DOWN) })
  if (RECONNECT) {
    const openAt = steps.findIndex((action) => action.label === "open")
    steps.splice(openAt + 1, 0, { label: "reconnect", bytes: "", drop: true })
  }
  for (const action of steps) {
    if (action.drop) {
      await previewFetch(port, "/drop", { method: "POST" }).catch(() => {})
      await sleep(SETTLE_MS * 6)
    } else {
      await previewFetch(port, "/input", { method: "POST", body: JSON.stringify({ data: action.bytes }) })
    }
    await sleep(SETTLE_MS)
    const snap0 = await snapshot()
    const grid = previewGrid(snap0)
    shots.push({ label: action.label, lines: snap0.text, grid })
  }
  child.kill("SIGTERM")
  await Promise.race([new Promise((resolveExit) => child.once("exit", resolveExit)), sleep(4000)])
  if (child.exitCode === null) child.kill("SIGKILL")
  return { shots, stderr }
}

// --- diff ------------------------------------------------------------------

function normalizeCell(text) {
  if (text === "" || text === " ") return text === "" ? "" : " "
  let out = ""
  for (const ch of text) {
    if (cellKind(ch.codePointAt(0)) === 2) continue
    out += ch
  }
  return out
}

// The preview folds a spacing mark (Devanagari vowel signs and friends) into
// the box of the non-ASCII cell before it so the browser can shape the pair;
// a real terminal keeps the mark in its own cell. Fold the terminal grid the
// same way before comparing, or every Indic name reads as a divergence.
function foldMarks(grid) {
  const out = grid.map((row) => row.slice())
  for (let y = 0; y < out.length; y++) {
    for (let x = 1; x < out[y].length; x++) {
      const cell = out[y][x]
      const prev = out[y][x - 1]
      if (typeof cell === "string" && /^\p{M}/u.test(cell) && typeof prev === "string" && prev !== "" && !/^[\x20-\x7e]*$/.test(prev)) {
        out[y][x - 1] = prev + cell
        out[y][x] = ""
      }
    }
  }
  return out
}

function diffStep(termShot, prevShot) {
  const termGrid = foldMarks(termShot.grid)
  const prevGrid = foldMarks(prevShot.grid ?? [])
  const cells = []
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const a = normalizeCell(termGrid[y]?.[x] ?? " ")
      const b = normalizeCell(prevGrid[y]?.[x] ?? " ")
      if (a !== b) cells.push({ x, y, terminal: a, preview: b })
    }
  }
  return { label: termShot.label, cellDiffs: cells.length, diffs: cells.slice(0, 200), truncated: cells.length > 200 }
}

async function main() {
  const work = tempDir("wa-tui-grid-diff-")
  // Live mode uses the real environment on purpose: the pass reads the linked
  // account's hub. Fixture mode isolates every state path.
  const env = LIVE
    ? { ...process.env, TERM: "xterm-256color", COLUMNS: String(COLS), LINES: String(ROWS) }
    : isolatedEnv(work, { TERM: "xterm-256color", COLUMNS: String(COLS), LINES: String(ROWS) })
  let hub = null
  let port = 0
  const ctlPath = join(work, "fake-hub-ctl")
  try {
    if (!LIVE) hub = await startFakeHub({ ...env, WA_FAKE_HUB_CTL: ctlPath, WA_FAKE_FIXTURE: FIXTURE })
    if (LIVE) {
      // Live pass: capture the terminal grids against the real hub. The preview
      // rig serves fixtures only, so there is nothing to diff against.
      const terminal = await runTerminal(env, hub, null)
      terminal.shots.forEach((shot) => {
        writeFileSync(join(OUT, `live-${shot.label}.txt`), shot.lines.join("\n") + "\n")
      })
      process.stdout.write(`live capture: ${terminal.shots.length} steps -> ${OUT}\n`)
      return
    }
    const [terminal, preview] = await Promise.all([
      runTerminal(env, hub, ctlPath),
      (async () => {
        port = await freePort()
        return runPreview(port)
      })(),
    ])
    const steps = terminal.shots.map((shot, index) => diffStep(shot, preview.shots[index] ?? { grid: [], label: shot.label }))
    const report = {
      binary: BINARY,
      columns: COLS,
      rows: ROWS,
      lang: LANG,
      now: NOW,
      live: LIVE,
      steps,
      terminalStderr: terminal.stderr,
      previewStderr: preview.stderr,
    }
    writeFileSync(join(OUT, "diff.json"), JSON.stringify(report, null, 2) + "\n")
    terminal.shots.forEach((shot, index) => {
      writeFileSync(join(OUT, `terminal-${shot.label}.txt`), shot.lines.join("\n") + "\n")
      const prev = preview.shots[index]
      if (prev) writeFileSync(join(OUT, `preview-${shot.label}.txt`), prev.lines.join("\n") + "\n")
    })
    const total = steps.reduce((sum, step) => sum + step.cellDiffs, 0)
    process.stdout.write(`grid diff: ${total} differing cells across ${steps.length} steps -> ${join(OUT, "diff.json")}\n`)
    for (const step of steps) {
      process.stdout.write(`  ${step.label}: ${step.cellDiffs} cells\n`)
    }
    if (total > 0) process.exitCode = 1
  } finally {
    if (hub) await hub.stop()
    removeTree(work)
  }
}

await main()
