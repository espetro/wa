// The Windows process identity check.
//
// A pid that belongs to another program must never be signalled, so the
// check is tested against processes that are not this wa daemon.

import assert from "node:assert/strict"
import { test } from "node:test"
import {
  isWaDaemonProcess,
  normalizeWindowsPath,
  type WindowsProcessQuery,
} from "../../src/cli/winproc.ts"

function query(over: Partial<{ name: string; executablePath: string | null; commandLine: string | null }> = {}): WindowsProcessQuery {
  return {
    ok: true,
    process: {
      pid: 4242,
      name: over.name ?? "wa.exe",
      executablePath: over.executablePath === undefined ? "C:\\Program Files\\wa\\wa.exe" : over.executablePath,
      commandLine: over.commandLine === undefined ? "\"C:\\Program Files\\wa\\wa.exe\" daemon run" : over.commandLine,
    },
  }
}

test("a wa daemon at our own path is ours", () => {
  const identity = {
    execPath: "C:\\Program Files\\wa\\wa.exe",
    imageName: "wa.exe",
  }
  assert.equal(isWaDaemonProcess(query(), identity), true)
})

test("a wa daemon at another path is not ours", () => {
  const identity = {
    execPath: "C:\\Users\\someone\\wa.exe",
    imageName: "wa.exe",
  }
  assert.equal(isWaDaemonProcess(query(), identity), false)
})

test("a foreign program is not ours, whatever its command line", () => {
  const identity = {
    execPath: "C:\\Program Files\\wa\\wa.exe",
    imageName: "wa.exe",
  }
  const foreign = query({
    name: "ping.exe",
    executablePath: "C:\\Windows\\System32\\ping.exe",
    commandLine: "C:\\Windows\\System32\\ping.exe -t 127.0.0.1",
  })
  assert.equal(isWaDaemonProcess(foreign, identity), false)
})

test("a wa.exe that runs another command is not ours", () => {
  const identity = {
    execPath: "C:\\Program Files\\wa\\wa.exe",
    imageName: "wa.exe",
  }
  const other = query({ commandLine: "\"C:\\Program Files\\wa\\wa.exe\" doctor" })
  assert.equal(isWaDaemonProcess(other, identity), false)
})

test("a process whose command line does not name the executable is not ours", () => {
  const identity = {
    execPath: "C:\\Program Files\\wa\\wa.exe",
    imageName: "wa.exe",
  }
  const mismatch = query({
    commandLine: "C:\\Windows\\System32\\cmd.exe \"C:\\Program Files\\wa\\wa.exe\" daemon run",
  })
  assert.equal(isWaDaemonProcess(mismatch, identity), false)
})

test("a failed query never identifies a process", () => {
  const identity = { execPath: "C:\\Program Files\\wa\\wa.exe", imageName: "wa.exe" }
  assert.equal(isWaDaemonProcess({ ok: false, process: null }, identity), false)
})

test("a pid that names nothing is not ours", () => {
  const identity = { execPath: "C:\\Program Files\\wa\\wa.exe", imageName: "wa.exe" }
  assert.equal(isWaDaemonProcess({ ok: true, process: null }, identity), false)
})

test("a path Windows does not report is not ours", () => {
  const identity = {
    execPath: "C:\\Program Files\\wa\\wa.exe",
    imageName: "wa.exe",
  }
  const noPath = query({ executablePath: null })
  assert.equal(isWaDaemonProcess(noPath, identity), false)
})

test("the development entrypoint is ours when the runtime is node", () => {
  const identity = {
    execPath: null,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    mainPath: "C:\\src\\wa\\hub\\src\\cli\\main.ts",
    imageName: "node.exe",
  }
  const dev = query({
    name: "node.exe",
    executablePath: "C:\\Program Files\\nodejs\\node.exe",
    // Windows quotes a path that holds a space.
    commandLine: "\"C:\\Program Files\\nodejs\\node.exe\" C:\\src\\wa\\hub\\src\\cli\\main.ts daemon run",
  })
  assert.equal(isWaDaemonProcess(dev, identity), true)
})

test("paths compare the same however they are written", () => {
  assert.equal(normalizeWindowsPath("C:/Program Files/wa/"), normalizeWindowsPath("c:\\program files\\wa"))
})
