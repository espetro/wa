import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { recordOnboard, defaultIdentity } from "../../src/onboard/onboard.ts"
import { warmupDays, warmupStatus } from "../../src/onboard/warmup.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-warmup-"))
}

function withEnv<T>(key: string, value: string | undefined, fn: () => T): T {
  const prev = process.env[key]
  try {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    return fn()
  } finally {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  }
}

test("no onboard.json means not in warmup", () => {
  const dir = tmp()
  try {
    const s = warmupStatus(dir, Date.now())
    assert.equal(s.linkedAt, null)
    assert.equal(s.daysSince, null)
    assert.equal(s.sendAllowed, true)
    assert.match(s.reason, /not in warmup/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("default is 2 read-only days after linkedAt", () => {
  const dir = tmp()
  try {
    withEnv("WA_WARMUP_DAYS", undefined, () => {
      recordOnboard(dir, defaultIdentity(), "dev", new Date("2026-01-01T00:00:00Z"))
      const day0 = warmupStatus(dir, Date.parse("2026-01-01T12:00:00Z"))
      assert.equal(day0.daysSince, 0)
      assert.equal(day0.sendAllowed, false)
      assert.match(day0.reason, /warmup day 1 of 2/)

      const day1 = warmupStatus(dir, Date.parse("2026-01-02T12:00:00Z"))
      assert.equal(day1.daysSince, 1)
      assert.equal(day1.sendAllowed, false)

      const day2 = warmupStatus(dir, Date.parse("2026-01-03T00:00:00Z"))
      assert.equal(day2.daysSince, 2)
      assert.equal(day2.sendAllowed, true)
      assert.match(day2.reason, /warmup complete/)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("WA_WARMUP_DAYS overrides; 0 disables", () => {
  const dir = tmp()
  try {
    recordOnboard(dir, defaultIdentity(), "dev", new Date("2026-01-01T00:00:00Z"))
    const now = Date.parse("2026-01-01T12:00:00Z")
    withEnv("WA_WARMUP_DAYS", "0", () => {
      assert.equal(warmupDays(), 0)
      const s = warmupStatus(dir, now)
      assert.equal(s.sendAllowed, true)
      assert.match(s.reason, /disabled/)
    })
    withEnv("WA_WARMUP_DAYS", "5", () => {
      assert.equal(warmupDays(), 5)
      assert.equal(warmupStatus(dir, now).sendAllowed, false)
      assert.equal(warmupStatus(dir, Date.parse("2026-01-07T00:00:00Z")).sendAllowed, true)
    })
    withEnv("WA_WARMUP_DAYS", "bogus", () => {
      assert.equal(warmupDays(), 2)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
