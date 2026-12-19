import assert from "node:assert/strict"
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { isWaDaemonArgv, looksLikeWaDaemon, processCommand, processExecutable } from "../../src/cli/daemon.ts"

const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")
const NON_WA_FIXTURE = resolve(import.meta.dirname, "../../../scripts/release-diagnostics/pid-fixture.mjs")
const DEAD_PID = 99_999_999

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")))
    child.on("close", (code) => resolveRun({ code, stdout }))
  })
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolveExit) => child.once("exit", () => resolveExit()))
}

test("isWaDaemonArgv accepts only this compiled binary or the allowed Node dev entrypoint", () => {
  const compiled = { execPath: "/usr/local/bin/wa" }
  const dev = { nodePath: "/usr/bin/node", mainPath: "/repo/hub/src/cli/main.ts" }
  assert.equal(isWaDaemonArgv(["/usr/local/bin/wa", "daemon", "run"], compiled), true)
  assert.equal(isWaDaemonArgv(["/usr/bin/node", "/repo/hub/src/cli/main.ts", "daemon", "run"], dev), true)

  // Renamed wa-like binary, other subcommands, extra args, relative paths, or the wrong runtime.
  assert.equal(isWaDaemonArgv(["/usr/local/bin/wa-copy", "daemon", "run"], compiled), false)
  assert.equal(isWaDaemonArgv(["/usr/local/bin/wa", "daemon", "status"], compiled), false)
  assert.equal(isWaDaemonArgv(["/usr/local/bin/wa", "daemon", "run", "--extra"], compiled), false)
  assert.equal(isWaDaemonArgv(["./wa", "daemon", "run"], compiled), false)
  assert.equal(isWaDaemonArgv(["/usr/bin/node", "/repo/hub/src/cli/main.ts", "daemon", "run"], compiled), false)
  assert.equal(isWaDaemonArgv(["/usr/local/bin/wa", "daemon", "run"], dev), false)
  assert.equal(isWaDaemonArgv(["/usr/bin/node", "/repo/other.ts", "daemon", "run"], dev), false)
  assert.equal(isWaDaemonArgv(["/usr/bin/node", "hub/src/cli/main.ts", "daemon", "run"], dev), false)
  assert.equal(isWaDaemonArgv(["/usr/bin/node", "/repo/hub/src/cli/main.ts", "daemon", "status"], dev), false)
  assert.equal(isWaDaemonArgv(["/bin/sleep", "daemon", "run"], compiled), false)
  assert.equal(isWaDaemonArgv([], compiled), false)
})

test("looksLikeWaDaemon rejects non-wa commands, null data, and mismatched paths", async () => {
  const identity = { execPath: process.execPath, nodePath: process.execPath, mainPath: MAIN }
  assert.equal(await looksLikeWaDaemon(DEAD_PID, `${process.execPath} daemon run`, identity), true)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, `${process.execPath} ${MAIN} daemon run`, identity), true)

  assert.equal(await looksLikeWaDaemon(DEAD_PID, "sleep 30", identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, "/bin/sleep daemon run", identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, `${process.execPath} ${NON_WA_FIXTURE} daemon run`, identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, `${process.execPath} daemon status`, identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, `node ${MAIN} daemon run`, identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, "relative/wa daemon run", identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, "/nonexistent/wa daemon run", identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, "", identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, "   ", identity), false)
  assert.equal(await looksLikeWaDaemon(DEAD_PID, null, identity), false)
  assert.equal(await looksLikeWaDaemon(0, `${process.execPath} daemon run`, identity), false)
  assert.equal(await looksLikeWaDaemon(-1, `${process.execPath} daemon run`, identity), false)
})

test("looksLikeWaDaemon accepts canonical paths containing spaces and rejects extra tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa space dir-"))
  try {
    const nodeLink = join(dir, "my node")
    symlinkSync(process.execPath, nodeLink)
    const spacedMain = join(dir, "my main.ts")
    writeFileSync(spacedMain, "")
    const canonicalMain = realpathSync(spacedMain)
    const identity = { nodePath: nodeLink, mainPath: canonicalMain }
    assert.equal(await looksLikeWaDaemon(DEAD_PID, `${nodeLink} ${canonicalMain} daemon run`, identity), true)
    assert.equal(await looksLikeWaDaemon(DEAD_PID, `${nodeLink} ${canonicalMain} daemon run extra`, identity), false)
    assert.equal(await looksLikeWaDaemon(DEAD_PID, `${nodeLink} other.ts daemon run`, identity), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("looksLikeWaDaemon checks the live OS executable, not just the claimed command line", async () => {
  const sleeper = spawn("/bin/sleep", ["30"], { stdio: "ignore" })
  const fakeNode = spawn(process.execPath, [NON_WA_FIXTURE, "daemon", "run"], { stdio: "ignore" })
  try {
    await new Promise((r) => setTimeout(r, 100))
    const sleepPid = sleeper.pid!
    const nodePid = fakeNode.pid!
    assert.equal(processExecutable(sleepPid), realpathSync("/bin/sleep"))
    assert.equal(processExecutable(nodePid), realpathSync(process.execPath))
    assert.equal(await looksLikeWaDaemon(sleepPid), false)
    // Even if a recycled pid's argv claims to be wa, the kernel's executable disagrees.
    assert.equal(await looksLikeWaDaemon(sleepPid, `${process.execPath} daemon run`, { execPath: process.execPath }), false)
    // Node's own binary matches, but the entrypoint is not hub/src/cli/main.ts.
    assert.match((await processCommand(nodePid)) ?? "", /daemon run$/)
    assert.equal(await looksLikeWaDaemon(nodePid), false)
  } finally {
    sleeper.kill("SIGKILL")
    fakeNode.kill("SIGKILL")
    await Promise.all([exited(sleeper), exited(fakeNode)])
  }
})

test("wa daemon stop refuses to kill an unrelated pid from a stale hub.pid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-daemon-pid-"))
  const stateDir = join(dir, "state")
  const unrelated = spawn("sleep", ["30"], { stdio: "ignore" })
  try {
    mkdirSync(join(stateDir, "wa"), { recursive: true })
    writeFileSync(join(stateDir, "wa", "hub.pid"), String(unrelated.pid))
    const res = await runCli(["daemon", "stop"], {
      ...process.env,
      XDG_STATE_HOME: stateDir,
      XDG_RUNTIME_DIR: join(dir, "run"),
      XDG_CONFIG_HOME: join(dir, "cfg"),
      WA_HUB_ADDR: join(dir, "run", "hub.addr"),
      WA_SIDECAR_ADDR: join(dir, "run", "sidecar.addr"),
      WA_SESSION_DB: join(dir, "session.db"),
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
    await exited(unrelated)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa daemon stop refuses to kill a non-wa Node process ending in daemon run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-daemon-node-pid-"))
  const unrelated = spawn(process.execPath, [NON_WA_FIXTURE, "daemon", "run"], { stdio: "ignore" })
  try {
    await new Promise((r) => setTimeout(r, 100))
    mkdirSync(join(stateDir(dir), "wa"), { recursive: true })
    writeFileSync(join(stateDir(dir), "wa", "hub.pid"), String(unrelated.pid))
    const res = await runCli(["daemon", "stop"], {
      ...process.env,
      XDG_STATE_HOME: stateDir(dir),
      XDG_RUNTIME_DIR: join(dir, "run"),
      XDG_CONFIG_HOME: join(dir, "cfg"),
      WA_HUB_ADDR: join(dir, "run", "hub.addr"),
      WA_SIDECAR_ADDR: join(dir, "run", "sidecar.addr"),
      WA_SESSION_DB: join(dir, "session.db"),
    })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /stale pid file/)
    assert.equal(unrelated.exitCode, null)
    assert.equal(unrelated.signalCode, null)
    assert.equal(existsSync(join(stateDir(dir), "wa", "hub.pid")), false)
  } finally {
    unrelated.kill("SIGKILL")
    await exited(unrelated)
    rmSync(dir, { recursive: true, force: true })
  }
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
          WA_HUB_ADDR: join(dir, "run", "hub.addr"),
          WA_SIDECAR_ADDR: join(dir, "run", "sidecar.addr"),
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
          WA_HUB_ADDR: join(dir, "run", "hub.addr"),
          WA_SIDECAR_ADDR: join(dir, "run", "sidecar.addr"),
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

test("wa daemon restart refuses to kill an unrelated pid and starts no daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-daemon-restart-refuse-"))
  const stateHome = join(dir, "state")
  const unrelated = spawn("sleep", ["30"], { stdio: "ignore" })
  try {
    await new Promise((r) => setTimeout(r, 100))
    mkdirSync(join(stateHome, "wa"), { recursive: true })
    writeFileSync(join(stateHome, "wa", "hub.pid"), String(unrelated.pid))
    const res = await runCli(["daemon", "restart"], {
      ...process.env,
      XDG_STATE_HOME: stateHome,
      XDG_RUNTIME_DIR: join(dir, "run"),
      XDG_CONFIG_HOME: join(dir, "cfg"),
      WA_SOCKET: join(dir, "run", "hub.sock"),
      WA_SIDECAR_SOCKET: join(dir, "run", "sidecar.sock"),
      WA_SESSION_DB: join(dir, "session.db"),
    })
    // The restart refuses: it says what it found and how to stop it by hand.
    assert.equal(res.code, 1)
    assert.match(res.stdout, /refusing to restart/)
    assert.match(res.stdout, /daemon stop/)
    // The unrelated process was NOT signalled.
    assert.equal(unrelated.exitCode, null)
    assert.equal(unrelated.signalCode, null)
    // The stale pid file is gone and no second daemon was started.
    assert.equal(existsSync(join(stateHome, "wa", "hub.pid")), false)
    assert.equal(existsSync(join(dir, "run", "hub.sock")), false)
  } finally {
    unrelated.kill("SIGKILL")
    await exited(unrelated)
    rmSync(dir, { recursive: true, force: true })
  }
})

function stateDir(dir: string): string {
  return join(dir, "state")
}
