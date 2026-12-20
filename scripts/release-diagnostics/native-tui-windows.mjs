// Windows counterpart of the compiled-TUI PTY trace in native-tui.mjs: drives
// wa.exe `tui` inside a ConPTY (scripts/release-diagnostics/conpty-driver.py,
// pywinpty) against the same fake hub, the same fixture, the same 120x30 size
// and the same Node oracle, then compares both the inferred trace and the
// character grid itself.
//
//   node scripts/release-diagnostics/native-tui-windows.mjs
//
// The comparison the release gate makes is semantic: cursorMessageId and
// viewportOffset per action, including Up and Down moving the message cursor
// and not only scrolling the viewport. This script makes that same comparison
// and adds the grid check the task asks for: every action's screen lines must
// equal the oracle's screen() lines cell for cell. A divergence in either
// fails the run.
//
// Overrides for local verification on POSIX hosts:
//   WA_TUI_BINARY   binary to drive (default dist/wa.exe on Windows,
//                   dist/wa-observability elsewhere; build it first)
//   WA_TUI_DRIVER   PTY driver script (default conpty-driver.py on Windows,
//                   pty-driver.py elsewhere)
//   WA_TUI_PYTHON   python executable for the driver (default python on
//                   Windows, /usr/bin/python3 elsewhere)
//
// What this does not prove: the legacy console host (conhost without
// ConPTY), real hardware, and phone pairing. See docs/WINDOWS.md.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { ACTIONS, AnsiScreen, inferFrame, nodeOracle, terminate } from "./native-tui.mjs"
import { FIXTURES, OUT, ROOT, isolatedEnv, removeTree, sleep, tempDir, writeJson, writeText } from "./common.mjs"

const COLUMNS = 120
const ROWS = 30
const IS_WINDOWS = process.platform === "win32"
const BINARY = resolve(process.env.WA_TUI_BINARY ?? join(ROOT, "dist", IS_WINDOWS ? "wa.exe" : "wa-observability"))
const DRIVER = resolve(process.env.WA_TUI_DRIVER ?? join(FIXTURES, IS_WINDOWS ? "conpty-driver.py" : "pty-driver.py"))
const PYTHON = process.env.WA_TUI_PYTHON ?? (IS_WINDOWS ? "python" : "/usr/bin/python3")

if (!existsSync(BINARY)) {
  process.stderr.write(`binary ${BINARY} missing; build it first (scripts/build.sh, or the windows job's wa.exe)\n`)
  process.exit(2)
}
if (!existsSync(DRIVER)) {
  process.stderr.write(`driver ${DRIVER} missing\n`)
  process.exit(2)
}

function linesMatch(observed, expected) {
  if (!Array.isArray(observed) || !Array.isArray(expected) || observed.length !== expected.length) return { match: false, reason: "length" }
  for (let y = 0; y < expected.length; y++) {
    if (observed[y] !== expected[y]) {
      return { match: false, row: y, observed: observed[y], expected: expected[y] }
    }
  }
  return { match: true }
}

async function startFakeHub(env) {
  const fixture = join(FIXTURES, "fake-hub.ts")
  const child = spawn(process.execPath, [fixture], { env, stdio: ["pipe", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  child.stdout.setEncoding("utf8")
  const ready = new Promise((resolveReady, reject) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      const line = stdout.split("\n")[0]
      if (!line) return
      try { resolveReady(JSON.parse(line)) } catch {}
    })
    child.once("error", reject)
    child.once("close", (code) => reject(new Error(`fake hub exited ${code}: ${stderr}`)))
  })
  const timeout = sleep(5000).then(() => { throw new Error("timed out starting fake hub") })
  const info = await Promise.race([ready, timeout])
  return { child, info, stderr: () => stderr }
}

// ps does not exist on Windows, so the POSIX terminate() cannot verify the
// command line there. The children stopped here are ones this script spawned,
// so the pid is known to be ours; child.kill is enough.
async function stopChild(child, expectedPart) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (IS_WINDOWS) {
    const done = new Promise((resolveClose) => child.once("close", resolveClose))
    child.kill()
    await Promise.race([done, sleep(4000)])
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    return
  }
  await terminate(child, expectedPart)
}

export async function nativeTuiWindows() {
  const model = await nodeOracle()
  writeJson("tui-node-oracle.json", { events: model.events, transcript: model.transcript, initialScreen: model.initialScreen })
  const work = tempDir("wa-native-tui-windows-")
  const env = isolatedEnv(work, { TERM: "xterm-256color", COLUMNS: String(COLUMNS), LINES: String(ROWS) })
  if (IS_WINDOWS) {
    // The smoke test isolates the same profile paths; the TUI gets them too so
    // nothing lands in the runner's real profile.
    for (const [key, dir] of [["USERPROFILE", "home"], ["LOCALAPPDATA", "localappdata"], ["APPDATA", "appdata"], ["TEMP", "tmp"], ["TMP", "tmp"]]) {
      mkdirSync(join(work, dir), { recursive: true })
      env[key] = join(work, dir)
    }
  }
  let hub
  let child
  let screen
  const events = []
  const observations = []
  let raw = ""
  let stderr = ""
  try {
    hub = await startFakeHub(env)
    const tuiEnv = { ...env, WA_HUB_ADDR: hub.info.endpoint, WA_TOKEN: hub.info.token, WA_AUTOSTART: "0" }
    child = spawn(PYTHON, [DRIVER, BINARY, "tui"], { env: tuiEnv, stdio: ["pipe", "pipe", "pipe"] })
    const done = new Promise((resolveExit) => child.once("close", (code, signal) => resolveExit({ code, signal })))
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => { stderr += chunk; raw += chunk })
    screen = new AnsiScreen(COLUMNS, ROWS)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { raw += chunk; screen.feed(chunk) })
    // Wait for the initial refresh() and message load to finish before sending keys,
    // so an in-flight refresh cannot reset the pane focus after Enter.
    await screen.next(0, (candidate) => candidate.lines.some((line) => line.includes("no rush (40)")) && candidate.lines.some((line) => line.includes("enter open")), 15000)
      .catch((error) => { throw new Error(`initial screen: ${error.message}`) })
    await sleep(400)
    const initialFrame = screen.frames.at(-1)
    const initialGrid = linesMatch(initialFrame?.lines, model.initialScreen)
    events.push({ type: "observation", action: "initial", screen: initialFrame?.lines })
    for (const action of ACTIONS) {
      const before = screen.frames.length
      events.push({ type: "key", action: action.label, bytes: JSON.stringify(action.bytes), frameBefore: before })
      child.stdin.write(action.bytes)
      let frame
      const wait = action.label === "open"
        ? screen.next(before, (candidate) => candidate.lines.some((line) => line.includes("shift+down select")) && !candidate.lines.some((line) => line.includes("▶ chats")), 15000)
        : screen.next(before, () => true, 8000)
      frame = await wait.catch((error) => { throw new Error(`${action.label}: ${error.message}`) })
      await sleep(120)
      frame = screen.frames.at(-1) ?? frame
      const inferred = inferFrame(frame, model)
      const observation = { type: "observation", action: action.label, ...inferred, screen: frame.lines }
      events.push(observation)
      observations.push(observation)
    }
    events.push({ type: "key", action: "quit", bytes: JSON.stringify("q"), frameBefore: screen.frames.length })
    child.stdin.write("q")
    child.stdin.end()
    const exit = await Promise.race([done, sleep(8000).then(() => null)])
    if (exit === null) await stopChild(child, DRIVER)
    const comparisons = observations.map((observation, index) => {
      const expected = model.events.find((event) => event.action === observation.action)
      const previous = observations[index - 1]
      const grid = linesMatch(observation.screen, expected?.screen)
      return {
        action: observation.action,
        expected: expected ? { cursorMessageId: expected.cursorMessageId, viewportOffset: expected.viewportOffset, cursorMarkerRow: expected.cursorMarkerRow } : null,
        observed: { cursorMessageId: observation.cursorMessageId, viewportOffset: observation.viewportOffset, cursorMarkerRow: observation.cursorMarkerRow },
        cursorMoved: previous && previous.cursorMessageId !== null && observation.cursorMessageId !== null ? previous.cursorMessageId !== observation.cursorMessageId : null,
        cursorVisible: observation.cursorMessageId !== null,
        viewportDelta: previous && previous.viewportOffset !== null && observation.viewportOffset !== null ? observation.viewportOffset - previous.viewportOffset : null,
        matchesNode: expected ? expected.cursorMessageId === observation.cursorMessageId && expected.viewportOffset === observation.viewportOffset : null,
        gridMatchesOracle: grid.match,
        gridDiff: grid.match ? null : { row: grid.row ?? null, observed: grid.observed ?? null, expected: grid.expected ?? null },
      }
    })
    const up = comparisons.find((comparison) => comparison.action === "up-1")
    const gridMismatches = comparisons.filter((comparison) => comparison.gridMatchesOracle !== true)
    const summary = {
      binary: BINARY,
      driver: DRIVER,
      python: PYTHON,
      platform: `${process.platform}-${process.arch}`,
      terminal: { columns: COLUMNS, rows: ROWS, console: IS_WINDOWS ? "ConPTY via pywinpty" : "pty" },
      fixture: "hub/test/tui/fixture.ts fixtureOptions(1800000000000), 120x30, en",
      fakeHub: "scripts/release-diagnostics/fake-hub.ts",
      comparisons,
      initialGridMatchesOracle: initialGrid.match,
      initialGridDiff: initialGrid.match ? null : { row: initialGrid.row ?? null, observed: initialGrid.observed ?? null, expected: initialGrid.expected ?? null },
      nativeViewportOnlyScrollConfirmed: up?.matchesNode === false && up?.cursorMoved === false && typeof up?.viewportDelta === "number" && up.viewportDelta < 0,
      vimControlMatchesNode: ["vim-k", "vim-j"].every((action) => comparisons.find((comparison) => comparison.action === action)?.matchesNode === true),
      gridMismatches,
      stderr,
      rawAnsi: join(OUT, "tui-windows.raw.ansi"),
      ndjson: join(OUT, "tui-windows.ndjson"),
    }
    writeText("tui-windows.raw.ansi", raw)
    writeText("tui-windows.ndjson", events.map((event) => JSON.stringify(event)).join("\n") + "\n")
    const grids = ["# initial (oracle vs observed)", "## oracle", ...(model.initialScreen ?? []), "## observed", ...(initialFrame?.lines ?? []), ""]
    for (const comparison of comparisons) {
      const expected = model.events.find((event) => event.action === comparison.action)
      const observed = observations.find((observation) => observation.action === comparison.action)
      grids.push(`=== ${comparison.action} ===`, "## oracle", ...(expected?.screen ?? []), "## observed", ...(observed?.screen ?? []), "")
    }
    writeText("tui-windows-grids.txt", grids.join("\n") + "\n")
    writeJson("tui-windows.json", summary)
    const mismatches = comparisons.filter((comparison) => comparison.matchesNode !== true)
    if (summary.nativeViewportOnlyScrollConfirmed || !summary.vimControlMatchesNode || mismatches.length > 0 || gridMismatches.length > 0 || !initialGrid.match) {
      throw new Error(`compiled TUI ${IS_WINDOWS ? "ConPTY" : "PTY"} trace diverged from Node oracle: ${JSON.stringify({ mismatches, gridMismatches, initialGrid })}; see ${join(OUT, "tui-windows.json")}`)
    }
    return summary
  } catch (error) {
    // A stalled trace still leaves evidence: the last committed frame, the
    // event log so far and the stderr tail say where the run stopped.
    const failure = {
      error: String(error?.stack ?? error),
      frames: screen?.frames.length ?? 0,
      lastLines: screen?.lines() ?? [],
      eventsTail: events.slice(-12),
      stderrTail: stderr.slice(-4000),
      rawTail: raw.slice(-8000),
    }
    writeJson("tui-windows-failure.json", failure)
    writeText("tui-windows-failure.txt", [
      `error: ${failure.error}`,
      `frames committed: ${failure.frames}`,
      "",
      "=== last screen ===",
      ...failure.lastLines,
      "",
      "=== events tail ===",
      ...failure.eventsTail.map((event) => JSON.stringify(event)),
      "",
      "=== stderr tail ===",
      failure.stderrTail,
    ].join("\n"))
    throw error
  } finally {
    writeText("tui-windows.raw.ansi", raw)
    writeText("tui-windows.ndjson", events.map((event) => JSON.stringify(event)).join("\n") + "\n")
    if (child && child.exitCode === null && child.signalCode === null) await stopChild(child, DRIVER)
    if (hub) await stopChild(hub.child, "fake-hub.ts")
    removeTree(work)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await nativeTuiWindows()
}
