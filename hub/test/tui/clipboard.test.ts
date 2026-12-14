// The native clipboard chain per platform, with a fake tool runner: no real clipboard is touched.

import assert from "node:assert/strict"
import { test } from "node:test"
import { type ClipboardEnvironment, type ClipboardTool, clipboardTools, createNativeClipboard, detectPlatform } from "../../src/tui/clipboard.ts"

const names = (info: ClipboardEnvironment) => clipboardTools(info).map((tool) => tool.command)

test("platform detection: macOS, Linux, WSL (env or /proc/version), Windows", () => {
  assert.equal(detectPlatform({ platform: "darwin", env: {} }), "macos")
  assert.equal(detectPlatform({ platform: "linux", env: {} }), "linux")
  assert.equal(detectPlatform({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } }), "wsl")
  assert.equal(detectPlatform({ platform: "linux", env: {}, procVersion: "Linux version 5.15.90.1-microsoft-standard-WSL2" }), "wsl")
  assert.equal(detectPlatform({ platform: "linux", env: {}, procVersion: "Linux version 6.8.0-generic (buildd)" }), "linux")
  assert.equal(detectPlatform({ platform: "win32", env: {} }), "windows")
  assert.equal(detectPlatform({ platform: "freebsd", env: {} }), "other")
})

test("each platform tries its tools in order", () => {
  assert.deepEqual(names({ platform: "darwin", env: {} }), ["pbcopy"])
  assert.deepEqual(names({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" } }), ["wl-copy", "xclip", "xsel"])
  assert.deepEqual(names({ platform: "linux", env: { DISPLAY: ":0" } }), ["xclip", "xsel"])
  assert.deepEqual(names({ platform: "linux", env: {} }), [], "no display: OSC 52 only")
  assert.deepEqual(names({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } }), ["clip.exe"])
  assert.deepEqual(names({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu", WAYLAND_DISPLAY: "wayland-0" } }), ["clip.exe", "wl-copy"])
  assert.deepEqual(names({ platform: "win32", env: {} }), ["clip"])
  assert.deepEqual(names({ platform: "freebsd", env: { DISPLAY: ":0" } }), [])
})

test("an ssh session skips every native tool and leaves OSC 52", () => {
  assert.deepEqual(names({ platform: "darwin", env: { SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22" } }), [])
  assert.deepEqual(names({ platform: "linux", env: { SSH_TTY: "/dev/pts/1", DISPLAY: ":0" } }), [])
})

test("the first tool that succeeds takes the text; a missing tool falls through to the next", async () => {
  const calls: string[] = []
  const written: Buffer[] = []
  const installed = new Set(["xsel"])
  const run = async (tool: ClipboardTool, input: Buffer): Promise<boolean> => {
    calls.push(tool.command)
    if (!installed.has(tool.command)) return false
    written.push(input)
    return true
  }
  const copy = createNativeClipboard({ platform: "linux", env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" } }, run)
  assert.equal(await copy("héllo ☕"), "xsel")
  assert.deepEqual(calls, ["wl-copy", "xclip", "xsel"])
  assert.equal(written[0]?.toString("utf8"), "héllo ☕")
  installed.clear()
  assert.equal(await copy("x"), null, "nothing installed: null, the OSC 52 copy stands alone")
})

test("clip.exe gets UTF-16LE with a byte order mark so non-ASCII text survives", async () => {
  let got: Buffer | undefined
  const copy = createNativeClipboard({ platform: "win32", env: {} }, async (_tool, input) => {
    got = input
    return true
  })
  assert.equal(await copy("añ☕"), "clip")
  assert.deepEqual([...(got ?? Buffer.alloc(0)).subarray(0, 2)], [0xff, 0xfe])
  assert.equal((got ?? Buffer.alloc(0)).subarray(2).toString("utf16le"), "añ☕")
})

test("the real runner reports a missing command as a failure instead of throwing", async () => {
  // A runner shaped like the real one, pointed at a path that does not exist (the real tools stay untouched).
  const missing = createNativeClipboard({ platform: "linux", env: { DISPLAY: ":0", PATH: "" } }, async (tool, input) => {
    const { spawn } = await import("node:child_process")
    return new Promise<boolean>((resolve) => {
      const child = spawn("/nonexistent/" + tool.command, [], { stdio: ["pipe", "ignore", "ignore"] })
      child.on("error", () => resolve(false))
      child.on("exit", (code) => resolve(code === 0))
      child.stdin.on("error", () => {})
      child.stdin.end(input)
    })
  })
  assert.equal(await missing("x"), null)
})
