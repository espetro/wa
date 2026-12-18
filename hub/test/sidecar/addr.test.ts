// The sidecar's published endpoint.
//
// On Windows the sidecar binds a loopback port and publishes it with a token
// in an address file; the file is what the hub reads to find it.

import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readSidecarAddr, sidecarAddrPath } from "../../src/sidecar/addr.ts"

test("the address file path honors WA_SIDECAR_ADDR", () => {
  const path = sidecarAddrPath({
    platform: "win32",
    env: { WA_SIDECAR_ADDR: "C:\\state\\sidecar.addr" },
    home: "C:\\Users\\u",
    tmp: "C:\\Users\\u\\AppData\\Local\\Temp",
  })
  assert.equal(path, "C:\\state\\sidecar.addr")
})

test("without an override the address file sits in the state dir", () => {
  const path = sidecarAddrPath({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
    home: "C:\\Users\\u",
    tmp: "C:\\Users\\u\\AppData\\Local\\Temp",
  })
  assert.equal(path, "C:\\Users\\u\\AppData\\Local\\wa\\sidecar.addr")
})

test("the published endpoint is read back", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-addr-"))
  try {
    const path = join(dir, "sidecar.addr")
    writeFileSync(path, "host=127.0.0.1\nport=54321\ntoken=abc123\n")
    const addr = readSidecarAddr(path)
    assert.ok(addr)
    assert.equal(addr.host, "127.0.0.1")
    assert.equal(addr.port, 54321)
    assert.equal(addr.token, "abc123")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a missing or unusable address file reads as nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-addr-"))
  try {
    assert.equal(readSidecarAddr(join(dir, "missing.addr")), null)
    const bad = join(dir, "bad.addr")
    writeFileSync(bad, "host=127.0.0.1\nport=0\ntoken=abc\n")
    assert.equal(readSidecarAddr(bad), null)
    writeFileSync(bad, "host=127.0.0.1\nport=54321\n")
    assert.equal(readSidecarAddr(bad), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
