import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  parsePairLine,
  runPair,
  type PairEvent,
  type PairSpawn,
  type SpawnOptions,
} from "../../src/onboard/pair.ts"
import { defaultIdentity, loadOnboard, recordOnboard, sessionExists } from "../../src/onboard/onboard.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-pair-"))
}

interface FakeScript {
  out?: string[]
  err?: string[]
  code?: number
  delayMs?: number
}

function fakeSpawn(script: FakeScript): { spawn: PairSpawn; calls: SpawnOptions[] } {
  const calls: SpawnOptions[] = []
  const spawn: PairSpawn = (opts) => {
    calls.push(opts)
    const done = new Promise<{ code: number | null; error?: string }>((resolve) => {
      setTimeout(() => {
        for (const l of script.err ?? []) opts.onLine("err", l)
        for (const l of script.out ?? []) opts.onLine("out", l)
        resolve({ code: script.code ?? 0 })
      }, script.delayMs ?? 0)
    })
    return { done, kill: () => {} }
  }
  return { spawn, calls }
}

function collect(): { events: PairEvent[]; emit: (ev: PairEvent) => void } {
  const events: PairEvent[] = []
  return { events, emit: (ev) => events.push(ev) }
}

test("parsePairLine maps wapair-style output to stages", () => {
  assert.deepEqual(parsePairLine("err", "connected, requesting pairing code…"), [{ stage: "link" }])
  assert.deepEqual(parsePairLine("out", "pairing code: K7P2-QM9X"), [{ stage: "code", code: "K7P2-QM9X" }])
  assert.deepEqual(parsePairLine("out", "paired as 123"), [{ stage: "connect" }])
  assert.deepEqual(parsePairLine("out", "success — restart whatsapp-tui"), [{ stage: "connect" }])
  const hist = parsePairLine("out", "history sync: 42 chats, 1337 messages")
  assert.deepEqual(hist, [{ stage: "history", chats: 42, messages: 1337 }])
  const lo = parsePairLine("err", "stream errored: device logged out")
  assert.equal(lo[0]?.loggedOut, true)
  assert.deepEqual(parsePairLine("out", "some random noise"), [])
  // structured forward-compat lines
  const j = parsePairLine("out", '{"stage":"history","chats":7,"messages":70}')
  assert.deepEqual(j, [{ stage: "history", chats: 7, messages: 70 }])
})

test("runPair pairs over a store file that holds no device", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake")
    const { spawn, calls } = fakeSpawn({ out: ["success"] })
    // A store file is not evidence of a device: every sidecar start creates
    // one. The pairing proceeds, and the old file is backed up and moved
    // aside, the way --force does it.
    const res = await runPair({ stateDir: dir, sessionDb, spawn, phone: "+15550000001" })
    assert.equal(res.ok, true, res.message)
    assert.equal(calls.length, 1)
    assert.ok(res.replacedPath, "the old store has to be moved aside")
    assert.ok(res.replacedBackupPath, "the old store has to be backed up")
    assert.ok(!existsSync(sessionDb) || readFileSync(sessionDb, "utf8") !== "fake")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair refuses when the live fact says a device is linked", async () => {
  const dir = tmp()
  try {
    const { spawn, calls } = fakeSpawn({ out: ["success"] })
    const res = await runPair({
      stateDir: dir,
      sessionDb: join(dir, "missing.db"),
      spawn,
      mode: "qr",
      linkProbe: async () => ({ paired: true, source: "hub" }),
    })
    assert.equal(res.ok, false)
    assert.match(res.message, /a device is linked right now/)
    assert.match(res.message, /wa pair --force/)
    assert.equal(calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runPair refuses when onboard.json exists even without session.db", async () => {
  const dir = tmp()
  try {
    recordOnboard(dir, defaultIdentity(), "dev")
    const { spawn, calls } = fakeSpawn({ out: ["success"] })
    const res = await runPair({ stateDir: dir, sessionDb: join(dir, "missing.db"), spawn, mode: "qr" })
    assert.equal(res.ok, false)
    assert.match(res.message, /was linked once/)
    // The refusal names the command that works.
    assert.match(res.message, /wa pair --force/)
    assert.equal(calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runPair --force re-pairs, pins identity, backs up session.db, emits stages", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake-session-bytes")
    recordOnboardForTest(dir)
    const { spawn, calls } = fakeSpawn({
      err: ["connected, requesting pairing code…"],
      out: ["pairing code: ABCD-1234", "paired as device1", "success"],
    })
    const { events, emit } = collect()
    const res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      mode: "code",
      phone: "+15550001111",
      force: true,
      emit,
      version: "test-1",
    })
    assert.equal(res.ok, true, res.message)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]?.args, ["pair", "--session-db", sessionDb, "--phone", "+15550001111"])
    const stages = events.map((e) => e.stage)
    assert.ok(stages.includes("link"))
    assert.ok(stages.includes("code"))
    assert.ok(stages.includes("connect"))
    assert.ok(stages.includes("done"))
    const codeEv = events.find((e) => e.stage === "code")
    assert.equal(codeEv?.code, "ABCD-1234")

    const ob = loadOnboard(dir)
    assert.equal(ob?.version, "test-1")
    assert.equal(ob?.identity.browser, "Chrome") // pinned from first record
    // the previous session is preserved as a backup before it is replaced
    const backupsDir = join(dir, "backups")
    const backups = readdirSync(backupsDir).filter((f) => f.startsWith("session-") && f.endsWith(".db"))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(backupsDir, backups[0] as string), "utf8"), "fake-session-bytes")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair --force moves the old session aside so the new pairing starts clean", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "old-session-bytes")
    const { spawn, calls } = fakeSpawn({ out: ["success"] })
    const res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      mode: "code",
      phone: "+15550001111",
      force: true,
    })
    assert.equal(res.ok, true, res.message)
    // the pair binary is pointed at the (now absent) session path
    assert.ok(calls[0]?.args.includes(sessionDb))
    // the old session is not where the new one will be written
    assert.equal(sessionExists(sessionDb), false)
    // and it is kept next to it, not deleted
    const replaced = readdirSync(srcDir).filter((f) => f.startsWith("session.db.replaced-"))
    assert.equal(replaced.length, 1)
    assert.equal(readFileSync(join(srcDir, replaced[0] as string), "utf8"), "old-session-bytes")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair --force restores the old session when pairing fails", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "old-session-bytes")
    const { spawn } = fakeSpawn({ err: ["stream errored: device logged out"], code: 1 })
    const res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      mode: "code",
      phone: "+15550001111",
      force: true,
    })
    assert.equal(res.ok, false)
    assert.equal(sessionExists(sessionDb), true)
    assert.equal(readFileSync(sessionDb, "utf8"), "old-session-bytes")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair with an injected spawner never extracts the embedded sidecar", async () => {
  const dir = tmp()
  const srcDir = tmp()
  const home = tmp()
  const prevState = process.env.XDG_STATE_HOME
  const prevHome = process.env.HOME
  try {
    // a state dir that must stay empty: no sidecar extraction may land here
    process.env.XDG_STATE_HOME = join(home, "state")
    process.env.HOME = home
    const sessionDb = join(srcDir, "session.db")
    const { spawn } = fakeSpawn({ out: ["success"] })
    const res = await runPair({ stateDir: dir, sessionDb, spawn, phone: "+15550001111" })
    assert.equal(res.ok, true, res.message)
    assert.equal(existsSync(join(home, "state", "wa", "bin")), false)
    assert.equal(existsSync(join(home, ".local", "state", "wa", "bin")), false)
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

function recordOnboardForTest(dir: string): void {
  // pre-existing onboard state with a distinctive identity to prove pinning
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "onboard.json"),
    JSON.stringify({
      linkedAt: "2026-01-01T00:00:00.000Z",
      identity: { os: "Mac OS", browser: "Chrome", platformType: "CHROME" },
      version: "old",
    }),
  )
}

test("runPair surfaces logged-out clearly and never retries", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake")
    const { spawn, calls } = fakeSpawn({
      err: ["stream errored: device logged out"],
      code: 1,
    })
    const { events, emit } = collect()
    const res = await runPair({ stateDir: dir, sessionDb, spawn, phone: "+15550000001", force: true, emit })
    assert.equal(res.ok, false)
    assert.equal(res.loggedOut, true)
    assert.match(res.message, /logged out/)
    assert.equal(calls.length, 1) // exactly one attempt, no loop
    assert.equal(loadOnboard(dir), null) // nothing recorded on failure
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair qr mode passes --qr and optional phone", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake")
    const { spawn, calls } = fakeSpawn({ out: ["qr: CODE", "success"] })
    const { events, emit } = collect()
    const res = await runPair({ stateDir: dir, sessionDb, spawn, mode: "qr", phone: "+15550000002", force: true, emit })
    assert.equal(res.ok, true)
    assert.deepEqual(calls[0]?.args, ["pair", "--session-db", sessionDb, "--qr", "--phone", "+15550000002"])
    const qr = events.find((e) => e.stage === "qr")
    assert.equal(qr?.data, "CODE")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair reports history sync counts from the probe", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake")
    const { spawn } = fakeSpawn({ out: ["paired as x", "success"] })
    const { events, emit } = collect()
    let polls = 0
    const res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      phone: "+15550000001",
      force: true,
      probe: async () => {
        polls += 1
        return { connected: true, chats: polls < 3 ? polls * 10 : 20, syncing: polls < 4 }
      },
      probeTimeoutMs: 5_000,
      emit,
    })
    assert.equal(res.ok, true)
    const hist = events.filter((e) => e.stage === "history")
    assert.ok(hist.length >= 3)
    assert.ok(hist.some((e) => e.chats === 20))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair restarts the sidecar after the link check and before the history probe", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake")
    const { spawn } = fakeSpawn({ out: ["success"] })
    const order: string[] = []
    const res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      force: true,
      linkCheck: async () => {
        order.push("linkCheck")
        return { linked: true, detail: "linked" }
      },
      afterLink: async () => {
        order.push("afterLink")
      },
      probe: async () => {
        order.push("probe")
        return { connected: true, chats: 3, syncing: false }
      },
      probeTimeoutMs: 5_000,
    })
    assert.equal(res.ok, true, res.message)
    // The sidecar restart has to happen while the pair is still running:
    // the history probe must read the sidecar that holds the new store.
    assert.deepEqual(order.slice(0, 3), ["linkCheck", "afterLink", "probe"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair binary missing surfaces a clean failure", async () => {
  const dir = tmp()
  try {
    const spawn: PairSpawn = () => ({
      done: Promise.resolve({ code: null, error: "spawn wapair ENOENT" }),
      kill: () => {},
    })
    const res = await runPair({ stateDir: dir, sessionDb: join(dir, "none.db"), spawn, phone: "+15550000001" })
    assert.equal(res.ok, false)
    assert.match(res.message, /pairing failed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runPair verifies the link through the sidecar, not through the exit code", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake-session-bytes")
    const { spawn } = fakeSpawn({ out: ["success"] })

    // The pair process exited with 0 but the store holds no device.
    let res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      force: true,
      linkCheck: async () => ({ linked: false, detail: "not linked" }),
    })
    assert.equal(res.ok, false)
    assert.match(res.message, /no linked device/)
    assert.match(res.message, /wa doctor/)

    // The store holds a device: the pair really linked.
    res = await runPair({
      stateDir: dir,
      sessionDb,
      spawn,
      force: true,
      linkCheck: async () => ({ linked: true, detail: "linked 1555@s.whatsapp.net" }),
    })
    assert.equal(res.ok, true)
    assert.equal(res.message, "paired")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("runPair refusal points at wa doctor and at the command that works", async () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const sessionDb = join(srcDir, "session.db")
    writeFileSync(sessionDb, "fake")
    recordOnboard(dir, defaultIdentity(), "dev")
    const { spawn } = fakeSpawn({ out: ["success"] })
    const res = await runPair({ stateDir: dir, sessionDb, spawn })
    assert.equal(res.ok, false)
    assert.match(res.message, /wa doctor/)
    // The store file is not evidence, so the refusal names the record that
    // is, and the command that works.
    assert.match(res.message, /onboard\.json/)
    assert.match(res.message, /wa pair --force/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})
