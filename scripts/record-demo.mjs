// Record a demo of the TUI as an asciinema cast, then render it to a GIF.
//
//   node scripts/record-demo.mjs [--binary dist/wa] [--cols 120] [--rows 30]
//     [--lang en] [--out docs/media] [--layout flat|grouped] [--name chat-list]
//
// The recording drives the compiled binary in a PTY against the synthetic fake
// hub (scripts/release-diagnostics/fake-hub.ts), the same one the release
// gate uses. It never touches a real WhatsApp session: the environment is
// isolated (HOME, XDG_* and the WA address files all point into a temp dir)
// and WA_AUTOSTART is off.
//
// The output is a .cast file (asciinema v2) and a .gif next to it. The GIF
// comes from `agg`, which renders a cast without a browser.
//
// Why a script and not a shell one-liner: the timing has to be exact. Each
// step waits for the screen to settle before the next key goes in, so the
// recording shows the TUI reacting, not a blur of keystrokes.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { AnsiScreen } from "./release-diagnostics/ansi-screen.mjs"
import { startFakeHub } from "./release-diagnostics/native-tui.mjs"
import { BINARY, FIXTURES, ROOT, isolatedEnv, removeTree, sleep, tempDir } from "./release-diagnostics/common.mjs"

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
function int(value, fallback, min, max) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

const COLS = int(arg("cols"), 120, 20, 400)
const ROWS = int(arg("rows"), 30, 4, 200)
const LANG = arg("lang") ?? "en"
const NAME = arg("name") ?? "chat-list"
const LAYOUT = arg("layout") ?? "flat"
const OUT = resolve(arg("out") ?? join(ROOT, "docs", "media"))
const BINARY_PATH = resolve(arg("binary") ?? join(ROOT, "dist", "wa"))

if (!existsSync(BINARY_PATH)) {
  process.stderr.write(`binary ${BINARY_PATH} missing; build it with pnpm -C hub build:native\n`)
  process.exit(2)
}
mkdirSync(OUT, { recursive: true })

/**
 * The keys the demo presses and what the screen has to show before the next
 * one goes in. The wait is what makes the recording legible.
 */
const STEPS = [
  { label: "chat list", bytes: "", wait: (lines) => lines.some((line) => line.includes("no rush (40)")) },
  { label: "command center", bytes: "\x0b", wait: (lines) => lines.some((line) => line.includes("mark as unread")) },
  { label: "command center closed", bytes: "\x1b", wait: (lines) => !lines.some((line) => line.includes("mark as unread")) },
  { label: "chat opened", bytes: "\r", wait: (lines) => lines.some((line) => line.includes("shift+down select")) },
]

async function main() {
  const work = tempDir("wa-rec-")
  const env = isolatedEnv(work, { TERM: "xterm-256color", COLUMNS: String(COLS), LINES: String(ROWS), WA_LANG: LANG })
  // The layout is a config value, so the recording shows it the way a user sets it.
  mkdirSync(join(work, "config", "wa"), { recursive: true })
  writeFileSync(
    join(work, "config", "wa", "config.json"),
    JSON.stringify({ list: { layout: LAYOUT, pinnedMax: 3, collapsed: [] } }, null, 2) + "\n",
  )

  const events = []
  const started = Date.now()
  const stamp = () => Number(((Date.now() - started) / 1000).toFixed(3))

  let hub
  let child
  try {
    hub = await startFakeHub(env)
    const tuiEnv = { ...env, WA_HUB_ADDR: hub.info.endpoint, WA_TOKEN: hub.info.token, WA_AUTOSTART: "0" }
    const driver = join(FIXTURES, "pty-driver.py")
    child = spawn("/usr/bin/python3", [driver, BINARY_PATH, "tui"], { env: tuiEnv, stdio: ["pipe", "pipe", "pipe"] })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => process.stderr.write(chunk))

    const screen = new AnsiScreen(COLS, ROWS)
    child.stdout.setEncoding("utf8")
    // The raw ANSI stream is what a cast replays, so it is kept beside the
    // parsed screen the steps wait on.
    let raw = ""
    child.stdout.on("data", (chunk) => {
      raw += chunk
      screen.feed(chunk)
    })

    for (const step of STEPS) {
      const before = raw.length
      if (step.bytes) child.stdin.write(step.bytes)
      await screen.next(screen.frames.length, (candidate) => step.wait(candidate.lines), 8000)
      await sleep(250)
      events.push([stamp(), "o", raw.slice(before)])
    }

    child.stdin.write("q")
    await sleep(300)

    // The asciinema v2 cast: a header line, then one [time, code, data] line per event.
    const header = {
      version: 2,
      width: COLS,
      height: ROWS,
      timestamp: Math.floor(Date.parse("2026-01-01T00:00:00Z") / 1000),
      env: { SHELL: "/bin/zsh", TERM: "xterm-256color", COLUMNS: String(COLS), LINES: String(ROWS) },
      title: `wa TUI: ${NAME}`,
    }
    const lines = [JSON.stringify(header)]
    for (const event of events) lines.push(JSON.stringify(event))
    const castPath = join(OUT, `${NAME}.cast`)
    writeFileSync(castPath, lines.join("\n") + "\n")
    process.stdout.write(`cast: ${castPath}\n`)

    const gifPath = join(OUT, `${NAME}.gif`)
    if (await renderGif(castPath, gifPath)) process.stdout.write(`gif:  ${gifPath}\n`)
    else process.stderr.write("agg did not render the cast; the .cast file is there to render by hand\n")
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
    if (hub) await hub.stop()
    removeTree(work)
  }
}

/** Renders a cast to a GIF with `agg`. */
function renderGif(castPath, gifPath) {
  return new Promise((resolveResult) => {
    const child = spawn("agg", ["--cols", String(COLS), "--rows", String(ROWS), castPath, gifPath], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.once("error", () => resolveResult(false))
    child.once("close", (code) => {
      if (code !== 0) process.stderr.write(stderr)
      resolveResult(code === 0 && existsSync(gifPath))
    })
  })
}

await main()
