// The native clipboard, platform by platform. The terminal's OSC 52 copy always goes out first (it
// works everywhere a terminal supports it, over ssh included); the tools here are the extra, for a
// local session whose terminal ignores OSC 52. The first tool that runs and succeeds wins.
//
//   macOS     pbcopy
//   Linux     wl-copy (Wayland), xclip, xsel (X11), chosen by WAYLAND_DISPLAY / DISPLAY
//   WSL       clip.exe, then the Linux tools (WSLg sets WAYLAND_DISPLAY)
//   Windows   clip (clip.exe)
//   anywhere  ssh sessions skip the tools: they would fill the remote machine's clipboard

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"

export type PlatformKind = "macos" | "linux" | "wsl" | "windows" | "other"

export interface ClipboardEnvironment {
  /** The platform id, as node:os reports it ("darwin", "linux", "win32", ...). */
  platform: string
  env: Record<string, string | undefined>
  /** The contents of /proc/version (Linux only), to tell WSL from a real Linux. */
  procVersion?: string
}

export interface ClipboardTool {
  command: string
  args: string[]
  /** How the text is written to stdin. clip.exe reads the console code page, so UTF-16LE with a BOM. */
  encoding: "utf8" | "utf16le"
}

/** Runs one tool with `input` on stdin and says whether it ran and exited 0. */
export type RunTool = (tool: ClipboardTool, input: Buffer) => Promise<boolean>

export function detectPlatform(info: ClipboardEnvironment): PlatformKind {
  if (info.platform === "darwin") return "macos"
  if (info.platform === "win32") return "windows"
  if (info.platform === "linux") {
    const { env } = info
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(info.procVersion ?? "")) return "wsl"
    return "linux"
  }
  return "other"
}

const CLIP_EXE: ClipboardTool = { command: "clip.exe", args: [], encoding: "utf16le" }
const WINDOWS_CLIP: ClipboardTool = { command: "clip", args: [], encoding: "utf16le" }

function linuxTools(env: Record<string, string | undefined>): ClipboardTool[] {
  const tools: ClipboardTool[] = []
  if (env.WAYLAND_DISPLAY) tools.push({ command: "wl-copy", args: [], encoding: "utf8" })
  if (env.DISPLAY) {
    tools.push({ command: "xclip", args: ["-selection", "clipboard"], encoding: "utf8" })
    tools.push({ command: "xsel", args: ["--clipboard", "--input"], encoding: "utf8" })
  }
  return tools
}

/** The tools to try, in order, for this machine. Empty means OSC 52 only. */
export function clipboardTools(info: ClipboardEnvironment): ClipboardTool[] {
  if (info.env.SSH_CONNECTION || info.env.SSH_TTY) return []
  switch (detectPlatform(info)) {
    case "macos":
      return [{ command: "pbcopy", args: [], encoding: "utf8" }]
    case "linux":
      return linuxTools(info.env)
    case "wsl":
      return [CLIP_EXE, ...linuxTools(info.env)]
    case "windows":
      return [WINDOWS_CLIP]
    default:
      return []
  }
}

function encode(tool: ClipboardTool, text: string): Buffer {
  if (tool.encoding === "utf8") return Buffer.from(text, "utf8")
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])
}

const REAL_RUN: RunTool = (tool, input) =>
  new Promise<boolean>((resolve) => {
    let done = false
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      resolve(ok)
    }
    try {
      const child = spawn(tool.command, tool.args, { stdio: ["pipe", "ignore", "ignore"] })
      const timer = setTimeout(() => {
        child.kill()
        finish(false)
      }, 3000)
      timer.unref()
      child.on("error", () => finish(false))
      child.on("exit", (code) => {
        clearTimeout(timer)
        finish(code === 0)
      })
      const stdin = child.stdin
      if (stdin) {
        stdin.on("error", () => {})
        stdin.end(input)
      }
    } catch {
      finish(false)
    }
  })

/**
 * A native clipboard writer for this machine. It resolves to the command that took the text, or
 * null when none did (the terminal's OSC 52 copy is then all there is). `run` is the seam tests
 * replace to fake which tools are installed.
 */
export function createNativeClipboard(info: ClipboardEnvironment, run: RunTool = REAL_RUN): (text: string) => Promise<string | null> {
  const tools = clipboardTools(info)
  return async (text) => {
    for (const tool of tools) {
      if (await run(tool, encode(tool, text))) return tool.command
    }
    return null
  }
}

/** The environment of this process. */
export function currentEnvironment(): ClipboardEnvironment {
  let procVersion: string | undefined
  if (process.platform === "linux") {
    try {
      procVersion = readFileSync("/proc/version", "utf8")
    } catch {
      procVersion = undefined
    }
  }
  return { platform: process.platform, env: process.env, procVersion }
}
