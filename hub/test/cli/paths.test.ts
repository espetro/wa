// The Windows path mapping, asserted on any host.
//
// The platform and the environment are stated explicitly, so these tests say
// what Windows would produce without needing a Windows host.

import assert from "node:assert/strict"
import { test } from "node:test"
import { configDir, pathContext, profilesPath, runtimeDir, sidecarSocketPath, socketPath, stateDir, tokenPath, type PathContext } from "../../src/cli/paths.ts"

function windows(env: Record<string, string | undefined> = {}): PathContext {
  return pathContext({
    platform: "win32",
    env: {
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      APPDATA: "C:\\Users\\u\\AppData\\Roaming",
      USERNAME: "u",
      ...env,
    },
    home: "C:\\Users\\u",
    tmp: "C:\\Users\\u\\AppData\\Local\\Temp",
  })
}

test("paths: Windows puts the state dir under %LOCALAPPDATA%\\wa", () => {
  assert.equal(stateDir(windows()), "C:\\Users\\u\\AppData\\Local\\wa")
  assert.equal(tokenPath("human", windows()), "C:\\Users\\u\\AppData\\Local\\wa\\human.token")
})

test("paths: Windows falls back to the home directory when %LOCALAPPDATA% is unset", () => {
  const ctx = windows({ LOCALAPPDATA: undefined })
  assert.equal(stateDir(ctx), "C:\\Users\\u\\AppData\\Local\\wa")
})

test("paths: Windows puts the config dir under %APPDATA%\\wa", () => {
  assert.equal(configDir(windows()), "C:\\Users\\u\\AppData\\Roaming\\wa")
  assert.equal(profilesPath(windows()), "C:\\Users\\u\\AppData\\Roaming\\wa\\profiles.json")
})

test("paths: Windows falls back to the home directory when %APPDATA% is unset", () => {
  const ctx = windows({ APPDATA: undefined })
  assert.equal(configDir(ctx), "C:\\Users\\u\\AppData\\Roaming\\wa")
})

test("paths: Windows keys the runtime dir on the user name, never on a uid", () => {
  const ctx = windows()
  assert.equal(runtimeDir(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\runtime\\u")
  assert.equal(socketPath(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\runtime\\u\\hub.sock")
  assert.equal(sidecarSocketPath(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\runtime\\u\\sidecar.sock")
  // `wa-0` and `wa--1` are the uid based names every Windows account would
  // have shared.
  for (const path of [runtimeDir(ctx), socketPath(ctx), sidecarSocketPath(ctx)]) {
    assert.equal(path.includes("wa-0"), false)
    assert.equal(path.includes("wa--1"), false)
  }
})

test("paths: Windows falls back to USER when USERNAME is unset", () => {
  const ctx = windows({ USERNAME: undefined, USER: "someone" })
  assert.equal(runtimeDir(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\runtime\\someone")
})

test("paths: the unix mapping is unchanged", () => {
  const ctx = pathContext({
    platform: "linux",
    env: { XDG_STATE_HOME: "/home/u/.local/state", XDG_CONFIG_HOME: "/home/u/.config" },
    home: "/home/u",
    tmp: "/tmp",
  })
  assert.equal(stateDir(ctx), "/home/u/.local/state/wa")
  assert.equal(configDir(ctx), "/home/u/.config/wa")
  assert.equal(profilesPath(ctx), "/home/u/.config/wa/profiles.json")
  assert.equal(tokenPath("reader", ctx), "/home/u/.local/state/wa/reader.token")
})
