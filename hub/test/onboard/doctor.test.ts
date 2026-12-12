import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { doctorExitCode, runDoctor, writeBundle } from "../../src/onboard/doctor.ts"
import { hashId } from "../../src/onboard/scrub.ts"
import { recordOnboard, defaultIdentity } from "../../src/onboard/onboard.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-doctor-"))
}

const JID = "5215512345678@s.whatsapp.net"
const PHONE = "+52 155 1234 5678"
const SECRET = "wa_tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0"

function seedState(dir: string): { sessionDb: string; audit: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const sessionDb = join(dir, "session.db")
  writeFileSync(sessionDb, "fake-db")
  chmodSync(sessionDb, 0o600)
  writeFileSync(join(dir, "human.token"), "tok\n", { mode: 0o600 })
  recordOnboard(dir, defaultIdentity(), "test", new Date("2026-01-01T00:00:00Z"))
  const audit = join(dir, "audit.jsonl")
  writeFileSync(
    audit,
    [
      JSON.stringify({ ts: 1, actor: "human", action: "read", chatAlias: "p_abc", allowed: true }),
      // planted PII that must never survive into a bundle
      JSON.stringify({ ts: 2, actor: "agent", action: "send", chat: JID, phone: PHONE, token: SECRET, text: "hello secret body", allowed: false, reason: `denied for ${JID}` }),
      `plain line with ${PHONE} and ${SECRET}`,
    ].join("\n") + "\n",
  )
  return { sessionDb, audit }
}

test("runDoctor reports pass/warn/fail with injected probes", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubSocket: "/tmp/no-hub.sock",
      sidecarSocket: "/tmp/no-sidecar.sock",
      hubProbe: async () => ({ connected: true, send_allowed: true }),
      sidecarProbe: async () => ({ connected: true }),
      now: () => Date.parse("2026-01-02T00:00:00Z"),
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("hub")?.status, "pass")
    assert.equal(byName.get("sidecar")?.status, "pass")
    assert.equal(byName.get("token_file")?.status, "pass")
    assert.equal(byName.get("session_db")?.status, "pass")
    assert.equal(byName.get("onboard")?.status, "pass")
    assert.equal(byName.get("warmup")?.status, "warn") // day 1 of 2
    assert.equal(byName.get("audit_log")?.status, "pass")
    assert.equal(report.facts.hub_reachable, true)
    assert.equal(doctorExitCode(report), 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor fails on bad token perms and missing session after onboard", async () => {
  const dir = tmp()
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, "human.token"), "tok\n", { mode: 0o644 })
    recordOnboard(dir, defaultIdentity(), "test")
    const report = await runDoctor({
      stateDir: dir,
      sessionDb: join(dir, "missing.db"),
      auditPath: join(dir, "none.jsonl"),
      hubProbe: async () => {
        throw new Error("down")
      },
      sidecarProbe: async () => {
        throw new Error("down")
      },
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("token_file")?.status, "fail")
    assert.equal(byName.get("session_db")?.status, "fail")
    assert.equal(byName.get("hub")?.status, "warn")
    assert.equal(byName.get("sidecar")?.status, "warn")
    assert.equal(doctorExitCode(report), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("writeBundle scrubs phones, jids, secrets and message text", async () => {
  const dir = tmp()
  const bundle = join(tmp(), "bundle")
  try {
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => ({ connected: false, send_allowed: false }),
      sidecarProbe: async () => ({ connected: false }),
    })
    writeBundle(bundle, report, dir, audit)

    const auditOut = readFileSync(join(bundle, "audit.jsonl"), "utf8")
    assert.ok(!auditOut.includes(JID), "jid leaked")
    assert.ok(!auditOut.includes("15512345678"), "phone leaked")
    assert.ok(!auditOut.includes("+52"), "phone prefix leaked")
    assert.ok(!auditOut.includes(SECRET), "secret leaked")
    assert.ok(!auditOut.includes("hello secret body"), "message text leaked")
    assert.ok(auditOut.includes(hashId(JID)), "jid not hashed consistently")
    // surviving structure: still valid-ish JSONL for the JSON lines
    const lines = auditOut.trim().split("\n")
    assert.equal(lines.length, 3)
    const parsed = JSON.parse(lines[1])
    assert.equal(parsed.chat, hashId(JID))
    assert.equal(parsed.token, "[redacted]")
    assert.equal(parsed.allowed, false)

    const reportOut = readFileSync(join(bundle, "report.json"), "utf8")
    assert.ok(!reportOut.includes(JID))
    assert.ok(!reportOut.includes(SECRET))
    const onboardOut = readFileSync(join(bundle, "onboard.json"), "utf8")
    assert.ok(onboardOut.includes('"browser": "Chrome"'))
    assert.ok(readFileSync(join(bundle, "warmup.json"), "utf8").includes("sendAllowed"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bundle, { recursive: true, force: true })
  }
})
