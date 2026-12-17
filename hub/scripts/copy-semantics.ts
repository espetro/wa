// Compiled-artifact probe for the native ScrollArea API identity fix.
//
// Under scriptc, assigning a wide object to a hand-mirrored narrow interface
// (or adding an extra slot such as `wrapped`) copies the object at the type
// boundary: patching `api.scroll` then mutates only the copy, so arrow keys
// scroll the viewport in the native binary while Node moves the cursor.
// This probe takes tui's real ScrollArea.Root API, types it through the
// library-derived TranscriptScrollApi, patches it the same way as
// `interceptTranscriptKeys` in hub/src/tui/main.ts, and then sends a real Up
// key through createTestApp so the focused Viewport invokes `api.scroll`.

import { ScrollArea, createTestApp } from "tui"
import type { Key } from "tui"
import type { TranscriptScrollApi } from "../src/tui/main.ts"

let wide: TranscriptScrollApi | null = null
let intercepted: TranscriptScrollApi | null = null
let wrappedApi: TranscriptScrollApi | null = null
let applicationCalls = 0
let cursorMoves = 0

function interceptTranscriptKeys(api: TranscriptScrollApi): void {
  if (wrappedApi === api) return
  wrappedApi = api
  const original = api.scroll.bind(api)
  api.scroll = (key: Key) => {
    applicationCalls += 1
    // The transcript's arrow keys move the message cursor before the viewport
    // is allowed to scroll. Returning true here mirrors keys() handling Up.
    if (key.name === "up") {
      cursorMoves += 1
      return true
    }
    return original(key)
  }
}

const app = createTestApp({
  columns: 30,
  rows: 6,
  surfaces: false,
  view: (frame) => {
    ScrollArea.Root(
      frame,
      {
        id: "probe",
        autoFocus: true,
        anchor: "end",
        lines: ["one", "two", "three", "four", "five"],
      },
      (area) => {
        wide = area.api
        interceptTranscriptKeys(area.api)
        intercepted = area.api
        ScrollArea.Viewport(area, { x: 0, y: 0, columns: 20, rows: 3 })
      },
    )
  },
})
app.focus("probe")
app.settle()
if (!wide || !intercepted) throw new Error("ScrollArea api was not captured")
const handle: TranscriptScrollApi = intercepted
const wideHandle: TranscriptScrollApi = wide
const endOffset = wideHandle.offset()
app.press("up")
app.settle()

const keys = Object.keys(wideHandle)
console.log(JSON.stringify({
  identical: handle === wideHandle,
  applicationCalls,
  cursorMoves,
  endOffset,
  offsetAfterUp: wideHandle.offset(),
  isAtEndAfterUp: wideHandle.isAtEnd(),
  wideKeys: keys,
  interceptedKeys: Object.keys(handle),
  hasWrappedSlot: "wrapped" in wideHandle || "wrapped" in handle,
  total: wideHandle.total(),
}))
