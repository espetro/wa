import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { backupSessionDb, backupsDir, defaultIdentity, loadOnboard, onboardPath, recordOnboard, sessionDbPath } from "../../src/onboard/onboard.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-onboard-"))
}

test("recordOnboard writes once-shaped state and pins identity", () => {
  const dir = tmp()
  try {
    const first = recordOnboard(dir, { os: "Mac OS", browser: "Chrome", platformType: "CHROME" }, "1.0.0", new Date("2026-01-01T00:00:00Z"))
    assert.equal(first.linkedAt, "2026-01-01T00:00:00.000Z")
    assert.equal(first.identity.browser, "Chrome")

    // A later pair must not rewrite the pinned identity.
    const second = recordOnboard(dir, { os: "Linux", browser: "Firefox", platformType: "FIREFOX" }, "2.0.0", new Date("2026-02-01T00:00:00Z"))
    assert.equal(second.identity.os, "Mac OS")
    assert.equal(second.identity.browser, "Chrome")
    assert.equal(second.linkedAt, "2026-02-01T00:00:00.000Z")
    assert.equal(second.version, "2.0.0")

    const loaded = loadOnboard(dir)
    assert.equal(loaded?.identity.platformType, "CHROME")
    assert.equal(loadOnboard(join(dir, "nope")), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("onboard.json is mode 0600", () => {
  const dir = tmp()
  try {
    recordOnboard(dir, defaultIdentity(), "dev")
    assert.equal(statSync(onboardPath(dir)).mode & 0o777, 0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("sessionDbPath honors WA_SESSION_DB", () => {
  const prev = process.env.WA_SESSION_DB
  const prevState = process.env.XDG_STATE_HOME
  try {
    process.env.WA_SESSION_DB = "/tmp/fake-session.db"
    assert.equal(sessionDbPath(), "/tmp/fake-session.db")
  } finally {
    if (prev === undefined) delete process.env.WA_SESSION_DB
    else process.env.WA_SESSION_DB = prev
  }
  // Without the override the path is wa's own, never whatsapp-tui's.
  try {
    delete process.env.WA_SESSION_DB
    process.env.XDG_STATE_HOME = "/tmp/wa-onboard-state"
    assert.match(sessionDbPath(), /wa[/\\]session\.db$/)
    assert.doesNotMatch(sessionDbPath(), /whatsapp-tui/)
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
  }
})

test("backupSessionDb copies with 0600 and keeps the last 3", () => {
  const dir = tmp()
  const srcDir = tmp()
  try {
    const src = join(srcDir, "session.db")
    writeFileSync(src, "fake-db")
    const t0 = new Date("2026-01-01T00:00:00Z")
    const paths: string[] = []
    for (let i = 0; i < 5; i++) {
      const p = backupSessionDb(dir, src, 3, new Date(t0.getTime() + i * 60_000))
      assert.ok(p)
      paths.push(p)
    }
    const remaining = backupSessionDb(dir, src, 3, new Date(t0.getTime() + 10 * 60_000))
    assert.ok(remaining)
    const files = readdirSync(backupsDir(dir)).filter((f) => f.endsWith(".db"))
    assert.equal(files.length, 3)
    for (const f of files) {
      assert.equal(statSync(join(backupsDir(dir), f)).mode & 0o777, 0o600)
    }
    // newest backup is the one just written
    assert.ok(files.some((f) => f.includes("001000")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test("backupSessionDb returns null when there is no session", () => {
  const dir = tmp()
  try {
    assert.equal(backupSessionDb(dir, join(dir, "missing.db")), null)
    mkdirSync(dir, { recursive: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
