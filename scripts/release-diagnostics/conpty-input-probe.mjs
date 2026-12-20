// Probe: what byte stream does a Node process see on stdin inside a ConPTY?
//
//   node scripts/release-diagnostics/conpty-input-probe.mjs          drive the probe
//   node scripts/release-diagnostics/conpty-input-probe.mjs --echo   run inside ConPTY
//
// The driver mode spawns conpty-driver.py around `node <this file> --echo`,
// writes the same key bytes the TUI trace sends, and prints every stdin data
// chunk the echo side receives, time-stamped. Run it on windows-latest (it
// needs pywinpty and a console) to see how ConPTY translates keys for a
// console application.

import { spawn } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { FIXTURES } from "./common.mjs"

const SELF = fileURLToPath(import.meta.url)
const DRIVER = join(FIXTURES, "conpty-driver.py")
const PYTHON = process.env.WA_TUI_PYTHON ?? "python"

// The same keys the TUI trace sends, plus q so the echo can exit.
const KEYS = [
  ["enter", "\r"],
  ["k", "k"],
  ["j", "j"],
  ["up", "\x1b[A"],
  ["down", "\x1b[B"],
]

// Driver mode can probe any console application: with no --echo flag the
// remaining arguments are the command to run inside ConPTY (default: this
// file's Node echo). `node conpty-input-probe.mjs app.exe arg` probes app.exe.

if (process.argv.includes("--echo")) {
  // Echo mode: report every stdin chunk as JSON so the driver side can see
  // exactly what a console application receives. WA_PROBE_RAW=1 asks for
  // raw mode first, the way the TUI does.
  const isTTY = process.stdin.isTTY === true
  process.stdout.write(JSON.stringify({ event: "tty", isTTY, hasSetRawMode: typeof process.stdin.setRawMode === "function" }) + "\n")
  if (process.env.WA_PROBE_RAW === "1" && isTTY) {
    try {
      process.stdin.setRawMode(true)
      process.stdout.write(JSON.stringify({ event: "raw", isRaw: process.stdin.isRaw === true }) + "\n")
    } catch (error) {
      process.stdout.write(JSON.stringify({ event: "raw-error", error: String(error) }) + "\n")
    }
  }
  process.stdin.setEncoding("utf8")
  const started = Date.now()
  process.stdin.on("data", (chunk) => {
    process.stdout.write(JSON.stringify({ t: Date.now() - started, chunk }) + "\n")
  })
  process.stdin.on("end", () => process.exit(0))
  setInterval(() => {}, 1000)
} else {
  const target = process.argv.slice(2)
  const argv = target.length > 0 ? target : [process.execPath, SELF, "--echo"]
  const child = spawn(PYTHON, [DRIVER, ...argv], {
    env: { ...process.env, LINES: "30", COLUMNS: "120", TERM: "xterm-256color", WA_PROBE_RAW: process.env.WA_PROBE_RAW ?? "1" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let out = ""
  let err = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { out += chunk })
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { err += chunk })
  const done = new Promise((resolveExit) => child.once("close", (code) => resolveExit(code)))

  // Give ConPTY and Node a moment to settle before the first key.
  await new Promise((resolveWait) => setTimeout(resolveWait, 1500))
  for (const [label, bytes] of KEYS) {
    process.stderr.write(`sending ${label}: ${JSON.stringify(bytes)}\n`)
    child.stdin.write(bytes)
    await new Promise((resolveWait) => setTimeout(resolveWait, 400))
  }
  child.stdin.write("q")
  child.stdin.end()
  const code = await Promise.race([done, new Promise((resolveWait) => setTimeout(() => resolveWait(null), 8000))])
  if (code === null) child.kill()
  process.stdout.write(out)
  if (err) process.stderr.write(`--- driver stderr ---\n${err}\n`)
  process.stderr.write(`exit=${code}\n`)
}
