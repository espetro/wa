import { spawn, execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { BINARY, FIXTURES, ROOT, execute, fileTree, isolatedEnv, processSnapshot, removeTree, sleep, tempDir, writeJson } from "./common.mjs"
import { buildHost } from "./compiler.mjs"

async function daemonModule() {
  return import(join(ROOT, "hub", "src", "cli", "daemon.ts"))
}

function commandOf(pid) {
  try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() } catch { return null }
}

function remainingRecorded(rows) {
  return rows.filter((row) => {
    const command = commandOf(row.pid)
    return command !== null && command === row.command
  })
}

async function stopRecorded(rows) {
  for (const row of [...rows].reverse()) {
    if (commandOf(row.pid) === row.command) {
      try { process.kill(row.pid, "SIGTERM") } catch {}
    }
  }
  const deadline = Date.now() + 4000
  while (Date.now() < deadline && remainingRecorded(rows).length > 0) await sleep(50)
  for (const row of [...rows].reverse()) {
    if (commandOf(row.pid) === row.command) {
      try { process.kill(row.pid, "SIGKILL") } catch {}
    }
  }
  await sleep(50)
  return remainingRecorded(rows)
}

function exited(child) {
  return new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })))
}

async function stopChild(child, expectedCommand) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const current = commandOf(child.pid)
  if (current !== expectedCommand) throw new Error(`owned process command changed for pid ${child.pid}: ${JSON.stringify(current)} != ${JSON.stringify(expectedCommand)}`)
  const done = exited(child)
  child.kill("SIGTERM")
  const result = await Promise.race([done, sleep(6000).then(() => null)])
  if (result === null) {
    const beforeKill = commandOf(child.pid)
    if (beforeKill === expectedCommand) child.kill("SIGKILL")
    await done
  }
}

async function waitForSocket(path, child, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    if (child.exitCode !== null || child.signalCode !== null) return false
    await sleep(50)
  }
  return false
}

async function observeSimple(label, command, args, looksLikeWaDaemon, processCommand) {
  const child = spawn(command, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] })
  const done = exited(child)
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  await sleep(100)
  const observedCommand = await processCommand(child.pid)
  const accepted = await looksLikeWaDaemon(child.pid, observedCommand)
  try { await stopChild(child, observedCommand) } finally { await done }
  return { label, spawned: [command, ...args], pid: child.pid, observedCommand, accepted, stdout, stderr }
}

async function observeDaemon(label, command, args, looksLikeWaDaemon, processCommand) {
  const work = tempDir(`wa-pid-${label}-`)
  const env = isolatedEnv(work)
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] })
  const done = exited(child)
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const observedCommand = await processCommand(child.pid)
  let ownedRows = [{ pid: child.pid, ppid: null, command: observedCommand }]
  let remainingAfterStop = []
  try {
    const socketReady = await waitForSocket(env.WA_HUB_ADDR, child)
    const accepted = await looksLikeWaDaemon(child.pid, observedCommand)
    const children = processSnapshot(child.pid)
    ownedRows = [...ownedRows, ...children]
    await stopChild(child, observedCommand)
    await done
    remainingAfterStop = remainingRecorded(ownedRows)
    const remainingAfterCleanup = remainingAfterStop.length ? await stopRecorded(remainingAfterStop) : []
    return { label, spawned: [command, ...args], pid: child.pid, socketReady, observedCommand, accepted, children, remainingAfterStop, remainingAfterCleanup, stdout, stderr }
  } finally {
    if (child.exitCode === null && child.signalCode === null && observedCommand) {
      await stopChild(child, observedCommand)
      await done
    }
    const remaining = remainingRecorded(ownedRows)
    if (remaining.length) await stopRecorded(remaining)
    removeTree(work)
  }
}

export async function pidValidation() {
  if (!existsSync(BINARY)) await buildHost()
  const { looksLikeWaDaemon: validateWaDaemon, processCommand } = await daemonModule()
  // The harness runs under Node, so tell the validator which compiled binary
  // represents this wa installation (mirroring `wa daemon stop`'s process.execPath).
  const looksLikeWaDaemon = (pid, cmd) => validateWaDaemon(pid, cmd, { execPath: BINARY })
  const rows = []
  rows.push(await observeSimple("unrelated-sleep", "/bin/sleep", ["10"], looksLikeWaDaemon, processCommand))
  rows.push(await observeSimple("non-wa-daemon-run-argv", process.execPath, [join(FIXTURES, "pid-fixture.mjs"), "daemon", "run"], looksLikeWaDaemon, processCommand))
  rows.push(await observeDaemon("compiled-wa-daemon", BINARY, ["daemon", "run"], looksLikeWaDaemon, processCommand))
  rows.push(await observeDaemon("node-development-daemon", process.execPath, [join(ROOT, "hub", "src", "cli", "main.ts"), "daemon", "run"], looksLikeWaDaemon, processCommand))
  const artifact = {
    rows,
    weakNonWaAcceptanceConfirmed: rows.find((row) => row.label === "non-wa-daemon-run-argv")?.accepted === true,
    compiledShapeAccepted: rows.find((row) => row.label === "compiled-wa-daemon")?.accepted === true,
    nodeDevelopmentShapeAccepted: rows.find((row) => row.label === "node-development-daemon")?.accepted === true,
  }
  const path = writeJson("pid-validation.json", artifact)
  const remaining = rows.flatMap((row) => row.remainingAfterCleanup ?? [])
  if (remaining.length) throw new Error(`pid matrix processes remain: ${JSON.stringify(remaining)}`)
  if (artifact.weakNonWaAcceptanceConfirmed || !artifact.compiledShapeAccepted || !artifact.nodeDevelopmentShapeAccepted) {
    throw new Error(`pid validation acceptance mismatch; see ${path}`)
  }
  return path
}

function stateSnapshot(root, env) {
  const pidPath = join(env.XDG_STATE_HOME, "wa", "hub.pid")
  let daemonPid = null
  try { daemonPid = Number(readFileSync(pidPath, "utf8").trim()) || null } catch {}
  const daemonCommand = daemonPid ? commandOf(daemonPid) : null
  return {
    rootExists: existsSync(root),
    stateHomeExists: existsSync(env.XDG_STATE_HOME),
    runtimeHomeExists: existsSync(env.XDG_RUNTIME_DIR),
    configHomeExists: existsSync(env.XDG_CONFIG_HOME),
    hubEndpointExists: existsSync(env.WA_HUB_ADDR),
    sidecarEndpointExists: existsSync(env.WA_SIDECAR_ADDR),
    sessionDbExists: existsSync(env.WA_SESSION_DB),
    pidFileExists: existsSync(pidPath),
    daemonPid,
    files: fileTree(root),
    daemonProcesses: daemonPid && daemonCommand ? [{ pid: daemonPid, ppid: null, command: daemonCommand }, ...processSnapshot(daemonPid)] : [],
  }
}

export async function unknownCommandTrace() {
  if (!existsSync(BINARY)) await buildHost()
  const work = tempDir("wa-unknown-command-")
  const env = isolatedEnv(work, { WA_AUTOSTART: "1" })
  const before = stateSnapshot(work, env)
  let result
  let cleanup = null
  let after
  let remainingBeforeForcedCleanup = []
  let remaining = []
  try {
    result = await execute(BINARY, ["release-unknown-command"], { env, timeoutMs: 20000, allowFailure: true })
    after = stateSnapshot(work, env)
    cleanup = await execute(BINARY, ["daemon", "stop"], { env, timeoutMs: 15000, allowFailure: true })
  } finally {
    if (existsSync(join(env.XDG_STATE_HOME, "wa", "hub.pid"))) {
      await execute(BINARY, ["daemon", "stop"], { env, timeoutMs: 15000, allowFailure: true }).catch(() => {})
    }
    remainingBeforeForcedCleanup = remainingRecorded(after?.daemonProcesses ?? [])
    remaining = remainingBeforeForcedCleanup.length ? await stopRecorded(remainingBeforeForcedCleanup) : []
    removeTree(work)
  }
  const artifact = {
    argv: ["release-unknown-command"],
    exitCode: result?.code,
    stdout: result?.stdout,
    stderr: result?.stderr,
    before,
    after,
    cleanup: cleanup ? { exitCode: cleanup.code, stdout: cleanup.stdout, stderr: cleanup.stderr } : null,
    remainingProcessesBeforeForcedCleanup: remainingBeforeForcedCleanup,
    remainingProcesses: remaining,
    rejectionAfterEnsureHubSideEffects: after?.daemonProcesses.length > 0 && /unknown command/.test(result?.stderr ?? ""),
  }
  const path = writeJson("unknown-command.json", artifact)
  if (remaining.length > 0) throw new Error(`unknown-command daemon processes remain: ${JSON.stringify(remaining)}`)
  const stateCreated = after && (after.hubSocketExists || after.sidecarSocketExists || after.sessionDbExists || after.pidFileExists || after.daemonProcesses.length > 0)
  if (result?.code !== 1 || stateCreated || artifact.rejectionAfterEnsureHubSideEffects) {
    throw new Error(`unknown command was not rejected side-effect free (exit=${result?.code}); see ${path}`)
  }
  return path
}
