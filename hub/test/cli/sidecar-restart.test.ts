// `wa sidecar restart` end to end against FAKE sidecar processes in temp dirs.
// The process name is unique per test, so these can never match (or signal) a real sidecar.

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, test } from "node:test"
import {
  defaultSidecarEnv,
  discover,
  fingerprint,
  matchSidecar,
  restartSidecar,
  sidecarStatus,
  type SidecarEnv,
} from "../../src/cli/sidecar-restart.ts"
import { writeFakeSidecar, type FakeVariant } from "./fake-sidecar.ts"

const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")
const dirs: string[] = []
const envs: SidecarEnv[] = []
/** Every pid this file spawned, so the teardown reaps exactly what we started. */
const spawned: number[] = []

interface Rig {
  dir: string
  bin: string
  env: SidecarEnv
  procEnv: Record<string, string>
}

function rig(variant: FakeVariant): Rig {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-"))
  dirs.push(dir)
  const name = `fakesc-${Math.random().toString(36).slice(2, 10)}`
  const bin = join(dir, name)
  writeFakeSidecar(bin, variant)
  const endpointFile = join(dir, "sidecar.addr")
  const stateDir = join(dir, "state")
  mkdirSync(stateDir)
  // HOME and WA_SESSION_DB are isolated as well: on macOS the session database
  // lives under the home directory, so a run without an isolated HOME points a
  // spawned sidecar at the owner's live session database.
  const home = join(dir, "home")
  mkdirSync(home, { recursive: true })
  const sessionDb = join(dir, "session.db")
  const procEnv = {
    HOME: home,
    WA_SESSION_DB: sessionDb,
    WA_SIDECAR_ADDR: endpointFile,
    WA_SIDECAR_BIN: bin,
    XDG_STATE_HOME: join(dir, "xdg"),
    XDG_DATA_HOME: join(dir, "xdg-data"),
    XDG_CONFIG_HOME: join(dir, "xdg-cfg"),
    WA_SIDECAR_PROCESS_NAME: name,
  }
  Object.assign(process.env, procEnv) // the spawned fake inherits this
  const env: SidecarEnv = {
    ...defaultSidecarEnv(),
    processName: name,
    endpointFile,
    stateDir,
    sessionDb,
    pollMs: 50,
    defaultBinary: async () => bin,
  }
  envs.push(env)
  return { dir, bin, env, procEnv }
}

function startFake(r: Rig, endpointFile = r.env.endpointFile): number {
  const c = spawn(r.bin, ["serve", "--session-db", join(r.dir, "session.db"), "--addr-file", endpointFile], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  })
  c.unref()
  spawned.push(c.pid!)
  return c.pid!
}

async function until(fn: () => Promise<boolean> | boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error("timeout waiting for condition")
}

async function killAll(env: SidecarEnv): Promise<void> {
  for (const p of await discover(env)) {
    try {
      process.kill(p.pid, "SIGKILL")
    } catch {}
  }
}

/**
 * Restart, and remember the pid the restart started. `restartSidecar` spawns a
 * detached sidecar that outlives the call, so the teardown has to know its pid.
 */
async function restart(
  opts: Parameters<typeof restartSidecar>[0],
  env: SidecarEnv,
): Promise<Awaited<ReturnType<typeof restartSidecar>>> {
  const res = await restartSidecar(opts, env)
  if (res.new?.pid) spawned.push(res.new.pid)
  return res
}

after(async () => {
  for (const e of envs) await killAll(e)
  // The sidecars that `restartSidecar` (and the CLI it drives) started are
  // detached and would otherwise outlive the test file, so every pid this file
  // spawned is reaped here. Only pids this file started are ever signalled.
  for (const pid of spawned) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

test("matchSidecar needs the name as argv0 or script, plus serve", () => {
  assert.equal(matchSidecar("/home/u/.local/bin/wa-sidecar serve", "wa-sidecar"), "/home/u/.local/bin/wa-sidecar")
  assert.equal(matchSidecar("/usr/bin/node /tmp/wa-sidecar serve", "wa-sidecar"), "/tmp/wa-sidecar")
  assert.equal(matchSidecar("wa-sidecar", "wa-sidecar"), null)
  assert.equal(matchSidecar("grep wa-sidecar serve", "wa-sidecar"), null)
  assert.equal(matchSidecar("claude -p run wa-sidecar serve now", "wa-sidecar"), null)
})

test("a started sidecar is pointed at an isolated session database, never a real home", async () => {
  const r = rig("ready")
  // The rig isolates HOME and WA_SESSION_DB, so the session database the
  // sidecar is started against has to live inside the rig's own directory.
  // A path under the real home directory would open the owner's live session
  // database, which is exactly what this test guards against.
  const res = await restart({ verifyTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, true, JSON.stringify(res))
  const sessionDb = r.env.sessionDb!
  assert.equal(sessionDb, join(r.dir, "session.db"))
  assert.ok(sessionDb.startsWith(r.dir + "/"), "the session database has to stay inside the rig")
  assert.ok(!sessionDb.startsWith(homedir() + "/"), "the session database must not live under the real home")
  // The spawned sidecar was told to use that database, not the real one.
  const running = await discover(r.env)
  assert.equal(running.length, 1)
  assert.match(running[0]!.command, /--session-db/)
  assert.ok(
    !running[0]!.command.includes(join(homedir(), "Library", "Application Support", "wa", "session.db")),
    "the spawned sidecar must not be pointed at the owner's live session database",
  )
})

test("restart: same binary, new pid, health verified, log + pidfile written", async () => {
  const r = rig("ready")
  const oldPid = startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ verifyTimeoutMs: 5000, stopTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.action, "restart")
  assert.equal(res.old?.pid, oldPid)
  assert.notEqual(res.new?.pid, oldPid)
  assert.equal(res.verification?.ok, true)
  assert.equal(res.verification?.degraded, false)
  assert.equal(res.installed, false)
  assert.equal(res.rollback.attempted, false)
  assert.equal(res.stop?.escalated, false)
  assert.equal(readFileSync(join(r.env.stateDir, "sidecar.pid"), "utf8"), String(res.new?.pid))
  assert.match(readFileSync(join(r.env.stateDir, "sidecar.log"), "utf8"), /fake sidecar ready/)
  assert.equal((await discover(r.env)).length, 1)
  assert.throws(() => process.kill(oldPid, 0))
})

test("restart: slow sidecar is waited for; stubborn old process is escalated to SIGKILL", async () => {
  const r = rig("stubborn")
  startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ verifyTimeoutMs: 5000, stopTimeoutMs: 400 }, r.env)
  assert.equal(res.stop?.escalated, true)
  assert.equal(res.stop?.signal, "SIGKILL")
  // the new process is also stubborn but ready: the restart itself verified fine
  assert.equal(res.ok, true, JSON.stringify(res))
  const s = rig("slow")
  startFake(s)
  await until(() => s.env.endpointLive(s.env.endpointFile))
  const res2 = await restart({ verifyTimeoutMs: 5000, stopTimeoutMs: 5000 }, s.env)
  assert.equal(res2.ok, true, JSON.stringify(res2))
  assert.ok((res2.verification?.waitedMs ?? 0) >= 200, "should have waited out connecting")
})

test("upgrade: new binary is installed over the old path, old one backed up, fingerprints differ", async () => {
  const r = rig("ready")
  const newBin = join(r.dir, "new-build")
  writeFakeSidecar(newBin, "slow") // different content
  const before = fingerprint(r.bin)!
  startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ binary: newBin, verifyTimeoutMs: 5000, stopTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.action, "upgrade")
  assert.equal(res.installed, true)
  assert.equal(res.old?.fingerprint?.sha256, before.sha256)
  assert.notEqual(res.new?.fingerprint?.sha256, before.sha256)
  assert.equal(res.new?.fingerprint?.sha256, fingerprint(newBin)?.sha256)
  assert.notEqual(res.new?.fingerprint?.ino, before.ino, "fresh inode, never overwritten in place")
  assert.ok(res.backup && existsSync(res.backup))
  assert.equal(fingerprint(res.backup!)?.sha256, before.sha256)
  assert.match(readFileSync(join(r.env.stateDir, "sidecar.log"), "utf8"), /fake sidecar slow/)
})

test("failed verification of an upgrade rolls back to the previous binary", async () => {
  const r = rig("ready")
  const badBin = join(r.dir, "bad-build")
  writeFakeSidecar(badBin, "error")
  const before = fingerprint(r.bin)!
  const oldPid = startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ binary: badBin, verifyTimeoutMs: 3000, stopTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, false)
  assert.equal(res.action, "upgrade")
  assert.equal(res.verification?.ok, false)
  assert.match(res.error ?? "", /verification failed/)
  assert.equal(res.rollback.attempted, true)
  assert.equal(res.rollback.ok, true, JSON.stringify(res.rollback))
  assert.equal(fingerprint(r.bin)?.sha256, before.sha256, "previous binary content restored")
  const procs = await discover(r.env)
  assert.equal(procs.length, 1, "exactly one sidecar left running")
  assert.notEqual(procs[0]!.pid, oldPid)
  const st = await sidecarStatus(r.env)
  assert.equal(st.health?.state, "ready")
})

test("same-binary restart that fails verification reports it without a rollback", async () => {
  const r = rig("stuck")
  startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ verifyTimeoutMs: 700, stopTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, false)
  assert.equal(res.rollback.attempted, false)
  assert.match(res.verification?.reason ?? "", /timeout/)
  assert.match(res.hint ?? "", /no rollback/)
})

test("a sidecar without health is verified through status and marked degraded", async () => {
  const r = rig("legacy")
  startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ verifyTimeoutMs: 5000, stopTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.verification?.degraded, true)
  assert.equal(res.verification?.source, "status-fallback")
})

test("ambiguous: two sidecar processes on our endpoint are refused without --force, nothing signalled", async () => {
  const r = rig("ready")
  const a = startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  // a second process with the same name, on the same endpoint
  const b = startFake(r)
  await until(async () => (await discover(r.env)).length === 2)
  const res = await restart({}, r.env)
  assert.equal(res.ok, false)
  assert.equal(res.action, "refused")
  assert.match(res.error ?? "", /ambiguous/)
  assert.equal((await discover(r.env)).length, 2)
  assert.doesNotThrow(() => process.kill(a, 0))
  assert.doesNotThrow(() => process.kill(b, 0))
  // --force stops both and leaves one
  const forced = await restart({ force: true, verifyTimeoutMs: 5000, stopTimeoutMs: 5000 }, r.env)
  assert.equal(forced.ok, true, JSON.stringify(forced))
  assert.equal((await discover(r.env)).length, 1)
})

test("a sidecar of another installation is reported, never signalled", async () => {
  const r = rig("ready")
  // the same binary, but serving another endpoint: it is not ours to stop
  const other = join(r.dir, "other.addr")
  const c = startFake(r, other)
  await until(async () => (await discover(r.env)).some((p) => !p.ours))
  const res = await restart({}, r.env)
  assert.equal(res.ok, false)
  assert.equal(res.action, "refused")
  assert.match(res.error ?? "", /not this installation/)
  assert.doesNotThrow(() => process.kill(c, 0))
})

test("a live endpoint with no identifiable process is refused", async () => {
  const r = rig("ready")
  // run the fake under a different name so it is not identifiable as the sidecar
  const other = join(r.dir, "something-else")
  writeFakeSidecar(other, "ready")
  const c = spawn(other, ["serve", "--session-db", join(r.dir, "session.db"), "--addr-file", r.env.endpointFile], { detached: true, stdio: "ignore", env: process.env })
  c.unref()
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({}, r.env)
  assert.equal(res.action, "refused")
  assert.match(res.error ?? "", /no .* process was found/)
  process.kill(c.pid!, "SIGKILL")
})

test("dry run prints the plan and changes nothing", async () => {
  const r = rig("ready")
  const newBin = join(r.dir, "new-build")
  writeFakeSidecar(newBin, "slow")
  const before = fingerprint(r.bin)!
  const pid = startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const res = await restart({ binary: newBin, dryRun: true }, r.env)
  assert.equal(res.ok, true)
  assert.equal(res.dryRun, true)
  assert.equal(res.action, "upgrade")
  assert.ok(res.steps.some((s) => /back up/.test(s)))
  assert.ok(res.steps.some((s) => /stop pid/.test(s)))
  assert.ok(res.steps.some((s) => /restore/.test(s)))
  assert.equal(fingerprint(r.bin)?.sha256, before.sha256)
  assert.doesNotThrow(() => process.kill(pid, 0))
  assert.equal((await discover(r.env))[0]?.pid, pid)
  assert.equal(existsSync(join(r.env.stateDir, "sidecar-backups")), false)
})

test("nothing running: restart starts the default binary", async () => {
  const r = rig("ready")
  const res = await restart({ verifyTimeoutMs: 5000 }, r.env)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.action, "start")
  assert.equal(res.old, undefined)
})

test("CLI: wa sidecar restart --json and --dry-run through the real entry point", async () => {
  const r = rig("ready")
  startFake(r)
  await until(() => r.env.endpointLive(r.env.endpointFile))
  const run = (args: string[]) =>
    new Promise<{ code: number; stdout: string }>((res) => {
      const c = spawn(process.execPath, [MAIN, ...args], {
        env: { ...process.env, ...r.procEnv, XDG_STATE_HOME: join(r.dir, "xdg") },
        stdio: ["ignore", "pipe", "ignore"],
      })
      let stdout = ""
      c.stdout.on("data", (d: Buffer) => (stdout += d.toString()))
      c.on("close", (code) => res({ code: code ?? -1, stdout }))
    })
  const dry = await run(["sidecar", "restart", "--dry-run", "--text"])
  assert.equal(dry.code, 0)
  assert.match(dry.stdout, /dry run: nothing was changed/)
  const real = await run(["--json", "sidecar", "restart", "--verify-timeout", "5"])
  const parsed = JSON.parse(real.stdout)
  assert.equal(real.code, 0, real.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.verification.ok, true)
  assert.equal(parsed.rollback.attempted, false)
  const st = JSON.parse((await run(["--json", "sidecar", "status"])).stdout)
  assert.equal(st.processes.length, 1)
  assert.equal(st.health.state, "ready")
})