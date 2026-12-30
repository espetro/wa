// The path mapping, asserted on any host.
//
// The platform and the environment are stated explicitly, so these tests say
// what a platform would produce without needing a host of that platform.
//
// There is no socket path and no runtime dir any more: every platform
// publishes a loopback endpoint in a file under the state dir.

import assert from "node:assert/strict"
import { test } from "node:test"
import {
  cacheDir,
  configDir,
  hubAddrPath,
  pathContext,
  profilesPath,
  sidecarAddrPath,
  socketPath,
  stateDir,
  tokenPath,
  type PathContext,
} from "../../src/cli/paths.ts"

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

test("paths: Windows publishes the endpoints in the state dir, not in a runtime dir", () => {
  const ctx = windows()
  assert.equal(hubAddrPath(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\hub.addr")
  assert.equal(sidecarAddrPath(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\sidecar.addr")
  // The legacy name points at the same file: it is an endpoint file, not a
  // socket.
  assert.equal(socketPath(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\hub.addr")
  for (const path of [hubAddrPath(ctx), sidecarAddrPath(ctx)]) {
    assert.equal(path.includes("wa-0"), false)
    assert.equal(path.includes("wa--1"), false)
    assert.equal(path.includes("runtime"), false)
  }
})

test("paths: the endpoint files can be pointed elsewhere", () => {
  const ctx = windows({ WA_HUB_ADDR: "C:\\custom\\hub.addr", WA_SIDECAR_ADDR: "C:\\custom\\sidecar.addr" })
  assert.equal(hubAddrPath(ctx), "C:\\custom\\hub.addr")
  assert.equal(sidecarAddrPath(ctx), "C:\\custom\\sidecar.addr")
})

test("paths: the legacy socket env names point at the endpoint files", () => {
  const ctx = windows({ WA_SOCKET: "C:\\legacy\\hub.addr", WA_SIDECAR_SOCKET: "C:\\legacy\\sidecar.addr" })
  assert.equal(hubAddrPath(ctx), "C:\\legacy\\hub.addr")
  assert.equal(sidecarAddrPath(ctx), "C:\\legacy\\sidecar.addr")
  // The explicit names win over the legacy ones.
  const explicit = windows({
    WA_SOCKET: "C:\\legacy\\hub.addr",
    WA_SIDECAR_SOCKET: "C:\\legacy\\sidecar.addr",
    WA_HUB_ADDR: "C:\\new\\hub.addr",
    WA_SIDECAR_ADDR: "C:\\new\\sidecar.addr",
  })
  assert.equal(hubAddrPath(explicit), "C:\\new\\hub.addr")
  assert.equal(sidecarAddrPath(explicit), "C:\\new\\sidecar.addr")
})

test("paths: Windows puts the cache dir under %LOCALAPPDATA%\\wa\\cache", () => {
  assert.equal(cacheDir(windows()), "C:\\Users\\u\\AppData\\Local\\wa\\cache")
  const ctx = windows({ LOCALAPPDATA: undefined })
  assert.equal(cacheDir(ctx), "C:\\Users\\u\\AppData\\Local\\wa\\cache")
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
  assert.equal(hubAddrPath(ctx), "/home/u/.local/state/wa/hub.addr")
  assert.equal(sidecarAddrPath(ctx), "/home/u/.local/state/wa/sidecar.addr")
})

test("paths: the cache dir is per-machine, not per-state-dir", () => {
  const linux = pathContext({
    platform: "linux",
    env: { XDG_CACHE_HOME: "/home/u/.cache", XDG_STATE_HOME: "/home/u/.local/state" },
    home: "/home/u",
    tmp: "/tmp",
  })
  assert.equal(cacheDir(linux), "/home/u/.cache/wa")
  const noXdg = pathContext({ platform: "linux", env: {}, home: "/home/u", tmp: "/tmp" })
  assert.equal(cacheDir(noXdg), "/home/u/.cache/wa")
  const mac = pathContext({ platform: "darwin", env: {}, home: "/Users/u", tmp: "/tmp" })
  assert.equal(cacheDir(mac), "/Users/u/Library/Caches/wa")
  // XDG_CACHE_HOME wins even on macOS, so tests and portable setups can move it.
  const macXdg = pathContext({ platform: "darwin", env: { XDG_CACHE_HOME: "/tmp/c" }, home: "/Users/u", tmp: "/tmp" })
  assert.equal(cacheDir(macXdg), "/tmp/c/wa")
})
