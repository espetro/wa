import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { formatMigrateResult, migrateFromWhatsappTui } from "../../src/onboard/migrate.ts"

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function seedLegacy(dir: string): string {
  const legacy = join(dir, "whatsapp-tui")
  mkdirSync(legacy, { recursive: true })
  return legacy
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test("migrate copies a legacy session into wa's own state dir", () => {
  const dir = tmp("wa-migrate-")
  const legacy = seedLegacy(dir)
  const state = join(dir, "state")
  try {
    writeFileSync(join(legacy, "session.db"), "legacy-bytes")
    writeFileSync(join(legacy, "session_meta.db"), "legacy-meta")
    withEnv({ XDG_STATE_HOME: state, WA_SESSION_DB: join(state, "wa", "session.db") }, () => {
      const r = migrateFromWhatsappTui({ from: legacy })
      assert.equal(r.dryRun, false)
      assert.equal(r.copied.length, 2)
      assert.equal(r.skipped.length, 0)
      const target = join(state, "wa", "session.db")
      assert.equal(readFileSync(target, "utf8"), "legacy-bytes")
      assert.equal(statSync(target).mode & 0o777, 0o600)
      // the source is untouched
      assert.equal(readFileSync(join(legacy, "session.db"), "utf8"), "legacy-bytes")
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("migrate dry run writes nothing", () => {
  const dir = tmp("wa-migrate-")
  const legacy = seedLegacy(dir)
  const state = join(dir, "state")
  try {
    writeFileSync(join(legacy, "session.db"), "legacy-bytes")
    withEnv({ XDG_STATE_HOME: state, WA_SESSION_DB: join(state, "wa", "session.db") }, () => {
      const r = migrateFromWhatsappTui({ from: legacy, dryRun: true })
      assert.equal(r.dryRun, true)
      assert.equal(r.copied.length, 1)
      assert.match(formatMigrateResult(r), /would copy/)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("migrate refuses to overwrite an existing session unless forced", () => {
  const dir = tmp("wa-migrate-")
  const legacy = seedLegacy(dir)
  const state = join(dir, "state")
  try {
    writeFileSync(join(legacy, "session.db"), "legacy-bytes")
    withEnv({ XDG_STATE_HOME: state, WA_SESSION_DB: join(state, "wa", "session.db") }, () => {
      const target = join(state, "wa", "session.db")
      mkdirSync(join(state, "wa"), { recursive: true })
      writeFileSync(target, "wa-bytes", { mode: 0o600 })
      const refused = migrateFromWhatsappTui({ from: legacy })
      assert.equal(refused.copied.length, 0)
      assert.equal(refused.skipped.length, 1)
      assert.match(refused.skipped[0]?.reason ?? "", /--force/)
      assert.equal(readFileSync(target, "utf8"), "wa-bytes")

      const forced = migrateFromWhatsappTui({ from: legacy, force: true })
      assert.equal(forced.copied.length, 1)
      assert.equal(readFileSync(target, "utf8"), "legacy-bytes")
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("migrate reports nothing found when the legacy dir has no session", () => {
  const dir = tmp("wa-migrate-")
  const state = join(dir, "state")
  try {
    withEnv({ XDG_STATE_HOME: state, WA_SESSION_DB: join(state, "wa", "session.db") }, () => {
      const r = migrateFromWhatsappTui({ from: join(dir, "empty") })
      assert.equal(r.copied.length, 0)
      assert.equal(r.skipped.length, 0)
      assert.match(formatMigrateResult(r), /no whatsapp-tui session files found/)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
