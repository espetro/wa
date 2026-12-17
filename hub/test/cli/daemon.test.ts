import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { looksLikeWaDaemon } from "../../src/cli/daemon.ts"

const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")

test("looksLikeWaDaemon only accepts a wa daemon run command line", () => {
  assert.equal(looksLikeWaDaemon(1234, "/usr/local/bin/wa daemon run"), true)
  assert.equal(looksLikeWaDaemon(1234, "node /repo/hub/src/cli/main.ts daemon run"), true)
  assert.equal(looksLikeWaDaemon(1234, "sleep 30"), false)
  assert.equal(looksLikeWaDaemon(1234, "/usr/local/bin/wa daemon status"), false)
  assert.equal(looksLikeWaDaemon(1234, null), false)
})

test("wa daemon stop refuses to kill an unrelated pid from a stale hub.pid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-daemon-pid-"))
  const stateDir = join(dir, "state")
  const unrelated = spawn("sleep", ["30"], { stdio: "ignore" })
  try {
    mkdirSync(join(stateDir, "wa"), { recursive: true })
    writeFileSync(join(stateDir, "wa", "hub.pid"), String(unrelated.pid))
    const res = await new Promise<{ code: number | null; stdout: string }>((resolveRun) => {
      const child = spawn(process.execPath, [MAIN, "daemon", "stop"], {
        env: {
          ...process.env,
          XDG_STATE_HOME: stateDir,
          XDG_RUNTIME_DIR: join(dir, "run"),
          XDG_CONFIG_HOME: join(dir, "cfg"),
          WA_SOCKET: join(dir, "run", "hub.sock"),
          WA_SIDECAR_SOCKET: join(dir, "run", "sidecar.sock"),
          WA_SESSION_DB: join(dir, "session.db"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")))
      child.on("close", (code) => resolveRun({ code, stdout }))
    })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /stale pid file/)
    // the unrelated process was NOT signalled
    assert.equal(unrelated.exitCode, null)
    assert.equal(unrelated.signalCode, null)
    // and the stale pid file was removed
    assert.equal(existsSync(join(stateDir, "wa", "hub.pid")), false)
  } finally {
    unrelated.kill("SIGKILL")
    await new Promise((r) => unrelated.once("exit", r))
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa daemon stop removes a pid file whose process is already gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-daemon-dead-"))
  try {
    mkdirSync(join(stateDir(dir), "wa"), { recursive: true })
    writeFileSync(join(stateDir(dir), "wa", "hub.pid"), "99999999")
    const res = await new Promise<{ code: number | null; stdout: string }>((resolveRun) => {
      const child = spawn(process.execPath, [MAIN, "daemon", "stop"], {
        env: {
          ...process.env,
          XDG_STATE_HOME: stateDir(dir),
          XDG_RUNTIME_DIR: join(dir, "run"),
          XDG_CONFIG_HOME: join(dir, "cfg"),
          WA_SOCKET: join(dir, "run", "hub.sock"),
          WA_SIDECAR_SOCKET: join(dir, "run", "sidecar.sock"),
          WA_SESSION_DB: join(dir, "session.db"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")))
      child.on("close", (code) => resolveRun({ code, stdout }))
    })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /hub not running/)
    assert.equal(existsSync(join(stateDir(dir), "wa", "hub.pid")), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function stateDir(dir: string): string {
  return join(dir, "state")
}
