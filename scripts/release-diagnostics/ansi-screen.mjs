// The ANSI screen model shared by the release diagnostics and the TUI grid
// comparison: parses the bytes a terminal would emit into a character grid.
// Wide glyphs occupy two cells (the second is ""), zero-width code points are
// skipped, and a frame commits on the synchronized-output end marker.
//
// Cell widths come from the tui package's own width tables, the same data the
// app lays out with, so the model matches what a conforming terminal does.

import { wide as WIDE_TABLE, zeroWidth as ZERO_TABLE } from "../../hub/node_modules/tui/dist/text/width-data.js"
import { clusterEnd, clusterWidth, scan } from "../../hub/node_modules/tui/dist/text/text.js"

// KIND[x]: 0 narrow, 1 wide, 2 zero width. Covers every code point below 0x40000.
const KIND = new Uint8Array(0x40000)
for (let i = 0; i < WIDE_TABLE.length; i += 2) KIND.fill(1, WIDE_TABLE[i], WIDE_TABLE[i + 1] + 1)
for (let i = 0; i < ZERO_TABLE.length; i += 2) KIND.fill(2, ZERO_TABLE[i], ZERO_TABLE[i + 1] + 1)

export function cellKind(codePoint) {
  return codePoint < KIND.length ? KIND[codePoint] : 0
}

export function wide(code) {
  return cellKind(code) === 1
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
