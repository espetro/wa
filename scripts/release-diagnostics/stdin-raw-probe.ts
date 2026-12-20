// scriptc stdin probe: compiled by scriptc for windows-latest and run inside
// ConPTY by conpty-input-probe.mjs. Reports what process.stdin delivers for
// the same keys the TUI trace sends, after asking for raw mode the way the
// TUI does. Keep it dependency-free: scriptc compiles this file alone.

const stdin = process.stdin as {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => void
  setEncoding?: (encoding: string) => void
  on: (event: string, listener: (chunk: unknown) => void) => void
}

const emit = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n")

emit({ event: "tty", isTTY: stdin.isTTY === true, hasSetRawMode: typeof stdin.setRawMode === "function" })
try {
  stdin.setRawMode?.(true)
  emit({ event: "raw", isRaw: stdin.isRaw === true })
} catch (error) {
  emit({ event: "raw-error", error: String(error) })
}
stdin.setEncoding?.("utf8")
const started = Date.now()
stdin.on("data", (chunk) => {
  // The chunk is a string once setEncoding ran; fall back to its length and
  // char codes when it is not.
  let text: string
  try {
    const value = chunk as { length?: number; charCodeAt?: (i: number) => number; toString: () => string }
    if (typeof value === "string" || (value && typeof value.charCodeAt === "function")) {
      text = value.toString()
    } else if (value && typeof value.length === "number") {
      let out = ""
      for (let i = 0; i < Math.min(value.length, 200); i++) out += String.fromCharCode(value.charCodeAt ? value.charCodeAt(i) : 0)
      text = `len=${value.length} codes=${JSON.stringify(out)}`
    } else {
      text = String(chunk)
    }
  } catch {
    text = String(chunk)
  }
  emit({ t: Date.now() - started, chunk: text })
})
setInterval(() => {}, 1000)
