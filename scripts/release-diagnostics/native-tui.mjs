import { spawn, execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { clusterEnd, clusterWidth, scan } from "../../hub/node_modules/tui/dist/text/text.js"
import { BINARY, FIXTURES, OUT, ROOT, isolatedEnv, processSnapshot, removeTree, sleep, tempDir, writeJson, writeText } from "./common.mjs"
import { buildHost } from "./compiler.mjs"

const COLUMNS = 120
const ROWS = 30
export const ACTIONS = [
  { label: "open", bytes: "\r" },
  { label: "vim-k", bytes: "k" },
  { label: "vim-j", bytes: "j" },
  { label: "up-1", bytes: "\x1b[A" },
  { label: "up-2", bytes: "\x1b[A" },
  { label: "down-1", bytes: "\x1b[B" },
]

function markerRow(screen) {
  const head = screen.findIndex((line) => line.includes("◀"))
  return head >= 0 ? head : screen.findIndex((line) => line.includes("▌"))
}

export async function nodeOracle() {
  const { harness, settle } = await import(pathToFileURL(join(ROOT, "hub", "test", "tui", "harness.ts")).href)
  const { fixtureOptions } = await import(pathToFileURL(join(ROOT, "hub", "test", "tui", "fixture.ts")).href)
  const h = await harness(fixtureOptions(1800000000000), COLUMNS, ROWS)
  const events = []
  try {
    const initialScreen = h.screen()
    for (const action of ACTIONS) {
      if (action.nativeOnly) continue
      h.app.input(action.bytes)
      await settle()
      h.app.settle()
      const screen = h.screen()
      events.push({
        type: "observation",
        action: action.label,
        cursorMessageId: h.controller.state.select.cursor,
        viewportOffset: h.controller.state.transcript.offset,
        viewportTotal: h.controller.state.transcript.total,
        viewportRows: h.controller.state.transcript.rows,
        cursorMarkerRow: markerRow(screen),
        screen,
      })
    }
    const { layoutFor } = await import(pathToFileURL(join(ROOT, "hub", "src", "tui", "main.ts")).href)
    const { transcriptRows } = await import(pathToFileURL(join(ROOT, "hub", "src", "tui", "view.ts")).href)
    const layout = layoutFor(COLUMNS, ROWS, "thread")
    const main = layout.main
    const transcript = { x: main.x, y: main.y + 1, columns: main.columns, rows: main.rows - 3 }
    const state = h.controller.state
    const list = state.messages[state.selectedChat] ?? []
    const rows = transcriptRows(list, Math.max(4, transcript.columns - 1), state.now, state.i18n)
    return { events, transcript, rows, initialScreen }
  } finally {
    await h.close()
  }
}

export class AnsiScreen {
  constructor(columns, rows, onFrame) {
    this.columns = columns
    this.rows = rows
    this.grid = Array.from({ length: rows }, () => Array(columns).fill(" "))
    this.x = 0
    this.y = 0
    this.raw = ""
    this.frames = []
    this.waiters = []
    this.onFrame = onFrame
  }

  lines() {
    return this.grid.map((row) => row.join("").trimEnd())
  }

  commit() {
    const frame = { number: this.frames.length + 1, grid: this.grid.map((row) => row.slice()), lines: this.lines() }
    this.frames.push(frame)
    this.onFrame?.(frame)
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.resolve(frame)
    }
  }

  next(after, predicate = () => true, timeoutMs = 5000) {
    const existing = this.frames.slice(after).find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, predicate, timer: null }
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter)
        reject(new Error(`timed out waiting for ANSI frame after ${after}`))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  // Bytes accumulate until a synchronized-output frame completes. Parsing only
  // whole frames keeps a grapheme cluster that a PTY read split in two intact:
  // the app wraps every frame in ?2026h/?2026l, so the marker is the boundary.
  feed(chunk) {
    this.raw += chunk
    const marker = "\x1b[?2026l"
    const end = this.raw.lastIndexOf(marker)
    if (end < 0) return
    const text = this.raw.slice(0, end + marker.length)
    this.raw = this.raw.slice(end + marker.length)
    this.parse(text)
  }

  parse(text) {
    let index = 0
    while (index < text.length) {
      const char = text[index]
      if (char === "\x1b") {
        const next = text[index + 1]
        if (next === undefined) break
        if (next === "]") {
          let end = text.indexOf("\x07", index + 2)
          const st = text.indexOf("\x1b\\", index + 2)
          if (st >= 0 && (end < 0 || st < end)) end = st + 1
          if (end < 0) break
          index = end + 1
          continue
        }
        if (next === "[") {
          let end = index + 2
          while (end < text.length && !/[@-~]/.test(text[end])) end++
          if (end >= text.length) break
          const body = text.slice(index + 2, end)
          const final = text[end]
          this.csi(body, final)
          index = end + 1
          continue
        }
        index += 2
        continue
      }
      if (char === "\r") { this.x = 0; index++; continue }
      if (char === "\n") { this.y = Math.min(this.rows - 1, this.y + 1); index++; continue }
      if (char === "\b") { this.x = Math.max(0, this.x - 1); index++; continue }
      if (char < " " || char === "\x7f") { index++; continue }
      // One grapheme cluster per step, measured by the same scanner the app
      // lays out with: a ZWJ emoji sequence is one wide cell, a base plus its
      // marks is one cell, a lone mark is zero width.
      const packed = scan(text, index, 1)
      const end = clusterEnd(packed)
      const cluster = text.slice(index, end)
      index = end
      const width = clusterWidth(packed)
      if (width === 0) continue
      if (this.x < this.columns && this.y < this.rows) this.grid[this.y][this.x] = cluster
      if (width === 2 && this.x + 1 < this.columns) this.grid[this.y][this.x + 1] = ""
      this.x = Math.min(this.columns - 1, this.x + width)
    }
  }

  csi(body, final) {
    const clean = body.replace(/^[?>=]/, "")
    const values = clean.split(";").map((value) => Number.parseInt(value, 10))
    const n = (index, fallback = 1) => Number.isFinite(values[index]) ? values[index] : fallback
    if (final === "H" || final === "f") {
      this.y = Math.max(0, Math.min(this.rows - 1, n(0) - 1))
      this.x = Math.max(0, Math.min(this.columns - 1, n(1) - 1))
    } else if (final === "A") this.y = Math.max(0, this.y - n(0))
    else if (final === "B") this.y = Math.min(this.rows - 1, this.y + n(0))
    else if (final === "C") this.x = Math.min(this.columns - 1, this.x + n(0))
    else if (final === "D") this.x = Math.max(0, this.x - n(0))
    else if (final === "G" || final === "`") this.x = Math.max(0, Math.min(this.columns - 1, n(0) - 1))
    else if (final === "J" && n(0, 0) === 2) {
      this.grid = Array.from({ length: this.rows }, () => Array(this.columns).fill(" "))
    } else if (final === "K") {
      const mode = n(0, 0)
      const start = mode === 0 ? this.x : 0
      const end = mode === 1 ? this.x : this.columns - 1
      for (let x = start; x <= end; x++) this.grid[this.y][x] = " "
    }
    if (body === "?2026" && final === "l") this.commit()
  }
}

function actualRow(frame, transcript, row) {
  return frame.grid[transcript.y + row]?.slice(transcript.x, transcript.x + transcript.columns - 1).join("").trim() ?? ""
}

function rowMatches(actual, row) {
  if (row.kind === "gap") return actual.replace(/[▌✓◀\s│]/g, "") === ""
  if (row.kind === "body" && row.text === "") return actual.replace(/[▌✓◀\s]/g, "") === ""
  if (row.kind === "head") return actual.includes(row.text) && (row.time === "" || actual.includes(row.time))
  return actual.includes(row.text)
}

export function inferFrame(frame, model) {
  const { transcript, rows } = model
  const candidates = []
  const limit = Math.max(0, rows.length - transcript.rows)
  for (let offset = 0; offset <= limit; offset++) {
    let matches = 0
    for (let row = 0; row < transcript.rows; row++) {
      if (rowMatches(actualRow(frame, transcript, row), rows[offset + row] ?? { kind: "gap", text: "" })) matches++
    }
    candidates.push({ offset, matches })
  }
  candidates.sort((a, b) => b.matches - a.matches)
  const best = candidates[0]
  const tied = candidates.filter((candidate) => candidate.matches === best?.matches)
  const viewportOffset = best && best.matches >= Math.max(3, Math.floor(transcript.rows * 0.65)) && tied.length === 1 ? best.offset : null
  const cursorMarkerRow = markerRow(frame.lines)
  let cursorMessageId = null
  if (viewportOffset !== null && cursorMarkerRow >= transcript.y && cursorMarkerRow < transcript.y + transcript.rows) {
    cursorMessageId = rows[viewportOffset + cursorMarkerRow - transcript.y]?.msgId ?? null
  }
  const transcriptText = frame.grid.slice(transcript.y, transcript.y + transcript.rows).map((line) => line.slice(transcript.x, transcript.x + transcript.columns - 1).join("").trimEnd())
  return {
    frame: frame.number,
    viewportOffset,
    viewportOffsetScore: best?.matches ?? 0,
    viewportOffsetCandidates: tied.length,
    cursorMessageId,
    cursorMarkerRow,
    cursorMarkerText: cursorMarkerRow >= 0 ? frame.lines[cursorMarkerRow] : null,
    visibleMessageNumbers: [...transcriptText.join("\n").matchAll(/\((\d+)\)/g)].map((match) => Number(match[1])),
  }
}

function commandOf(pid) {
  try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() } catch { return null }
}

export async function terminate(child, expectedPart) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const command = commandOf(child.pid)
  if (!command?.includes(expectedPart)) throw new Error(`refusing to stop unexpected pid ${child.pid}: ${command}`)
  const done = new Promise((resolve) => child.once("close", resolve))
  child.kill("SIGTERM")
  const stopped = await Promise.race([done.then(() => true), sleep(4000).then(() => false)])
  if (!stopped) {
    if (commandOf(child.pid)?.includes(expectedPart)) child.kill("SIGKILL")
    await done
  }
}

async function startFakeHub(env) {
  const fixture = join(FIXTURES, "fake-hub.ts")
  const child = spawn(process.execPath, [fixture], { env, stdio: ["pipe", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  child.stdout.setEncoding("utf8")
  const ready = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      const line = stdout.split("\n")[0]
      if (!line) return
      try { resolve(JSON.parse(line)) } catch {}
    })
    child.once("error", reject)
    child.once("close", (code) => reject(new Error(`fake hub exited ${code}: ${stderr}`)))
  })
  const timeout = sleep(5000).then(() => { throw new Error("timed out starting fake hub") })
  const info = await Promise.race([ready, timeout])
  return { child, info, stderr: () => stderr, stop: () => terminate(child, fixture) }
}

export async function nativeTui() {
  if (!existsSync(BINARY)) await buildHost()
  const model = await nodeOracle()
  writeJson("tui-node-oracle.json", { events: model.events, transcript: model.transcript })
  const work = tempDir("wa-native-tui-")
  const env = isolatedEnv(work, { TERM: "xterm-256color", COLUMNS: String(COLUMNS), LINES: String(ROWS) })
  let hub
  let child
  const events = []
  const observations = []
  let raw = ""
  try {
    hub = await startFakeHub(env)
    const tuiEnv = { ...env, WA_HUB_ADDR: hub.info.endpoint, WA_TOKEN: hub.info.token, WA_AUTOSTART: "0" }
    const driver = join(FIXTURES, "pty-driver.py")
    child = spawn("/usr/bin/python3", [driver, BINARY, "tui"], { env: tuiEnv, stdio: ["pipe", "pipe", "pipe"] })
    const done = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })))
    let stderr = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => { stderr += chunk; raw += chunk })
    const screen = new AnsiScreen(COLUMNS, ROWS, (frame) => {
      const summary = inferFrame(frame, model)
      events.push({ type: "frame", ...summary })
    })
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { raw += chunk; screen.feed(chunk) })
    // Wait for the initial refresh() and message load to finish before sending keys,
    // so an in-flight refresh cannot reset the pane focus after Enter.
    await screen.next(0, (candidate) => candidate.lines.some((line) => line.includes("no rush (40)")) && candidate.lines.some((line) => line.includes("enter open")), 8000)
    await sleep(400)
    for (const action of ACTIONS) {
      const before = screen.frames.length
      events.push({ type: "key", action: action.label, bytes: JSON.stringify(action.bytes), frameBefore: before })
      child.stdin.write(action.bytes)
      let frame
      if (action.label === "open") {
        frame = await screen.next(before, (candidate) => candidate.lines.some((line) => line.includes("shift+down select")) && !candidate.lines.some((line) => line.includes("▶ chats")), 8000)
      } else {
        frame = await screen.next(before, () => true, 5000)
      }
      await sleep(120)
      frame = screen.frames.at(-1) ?? frame
      const inferred = inferFrame(frame, model)
      const observation = { type: "observation", action: action.label, ...inferred, screen: frame.lines }
      events.push(observation)
      observations.push(observation)
    }
    events.push({ type: "key", action: "quit", bytes: JSON.stringify("q"), frameBefore: screen.frames.length })
    child.stdin.write("q")
    const exit = await Promise.race([done, sleep(5000).then(() => null)])
    if (exit === null) await terminate(child, "pty-driver.py")
    const descendants = processSnapshot(child.pid)
    const comparisons = observations.map((observation, index) => {
      const expected = model.events.find((event) => event.action === observation.action)
      const previous = observations[index - 1]
      return {
        action: observation.action,
        expected: expected ? { cursorMessageId: expected.cursorMessageId, viewportOffset: expected.viewportOffset, cursorMarkerRow: expected.cursorMarkerRow } : null,
        observed: { cursorMessageId: observation.cursorMessageId, viewportOffset: observation.viewportOffset, cursorMarkerRow: observation.cursorMarkerRow },
        cursorMoved: previous && previous.cursorMessageId !== null && observation.cursorMessageId !== null ? previous.cursorMessageId !== observation.cursorMessageId : null,
        cursorVisible: observation.cursorMessageId !== null,
        viewportDelta: previous && previous.viewportOffset !== null && observation.viewportOffset !== null ? observation.viewportOffset - previous.viewportOffset : null,
        matchesNode: expected ? expected.cursorMessageId === observation.cursorMessageId && expected.viewportOffset === observation.viewportOffset : null,
      }
    })
    const up = comparisons.find((comparison) => comparison.action === "up-1")
    const summary = {
      binary: BINARY,
      terminal: { columns: COLUMNS, rows: ROWS, pty: "scripts/release-diagnostics/pty-driver.py" },
      fakeHub: "scripts/release-diagnostics/fake-hub.ts",
      comparisons,
      nativeViewportOnlyScrollConfirmed: up?.matchesNode === false && up?.cursorMoved === false && typeof up?.viewportDelta === "number" && up.viewportDelta < 0,
      vimControlMatchesNode: ["vim-k", "vim-j"].every((action) => comparisons.find((comparison) => comparison.action === action)?.matchesNode === true),
      stderr,
      remainingDescendants: descendants,
      rawAnsi: join(OUT, "tui-native.raw.ansi"),
      ndjson: join(OUT, "tui-native.ndjson"),
    }
    writeText("tui-native.raw.ansi", raw)
    writeText("tui-native.ndjson", events.map((event) => JSON.stringify(event)).join("\n") + "\n")
    writeJson("tui-native.json", summary)
    if (descendants.length) throw new Error(`TUI descendants remain: ${JSON.stringify(descendants)}`)
    const mismatches = comparisons.filter((comparison) => comparison.matchesNode !== true)
    if (summary.nativeViewportOnlyScrollConfirmed || !summary.vimControlMatchesNode || mismatches.length > 0) {
      throw new Error(`compiled TUI PTY trace diverged from Node oracle: ${JSON.stringify(mismatches)}; see ${join(OUT, "tui-native.json")}`)
    }
    return summary
  } finally {
    writeText("tui-native.raw.ansi", raw)
    writeText("tui-native.ndjson", events.map((event) => JSON.stringify(event)).join("\n") + "\n")
    if (child && child.exitCode === null && child.signalCode === null) await terminate(child, "pty-driver.py")
    if (hub) await hub.stop()
    removeTree(work)
  }
}
