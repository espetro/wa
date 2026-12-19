import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { doctorExitCode, runDoctor, writeBundle } from "../../src/onboard/doctor.ts"
import { hashId } from "../../src/onboard/scrub.ts"
import { recordOnboard, defaultIdentity } from "../../src/onboard/onboard.ts"
import type { EndpointState, EndpointStateKind } from "../../src/hubaddr.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-doctor-"))
}

/** A fake endpoint probe: the state the test wants the doctor to find. */
function fakeEndpoint(kind: EndpointStateKind, path: string, detail?: string): EndpointState {
  if (kind === "published" || kind === "alive" || kind === "refused") {
    return { kind, path, addr: { host: "127.0.0.1", port: 5123, token: "t".repeat(64) }, detail }
  }
  return { kind, path, detail }
}

const JID = "15550000003@s.whatsapp.net"
const PHONE = "+1 555 000 0003"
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

test("runDoctor does not report a mode failure on Windows", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    // Windows reports 0666 and 0777 for everything: there are no POSIX modes
    // there, and the per-user directory ACL is the access control.
    chmodSync(dir, 0o777)
    chmodSync(join(dir, "human.token"), 0o666)
    const opts = {
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubEndpoint: "C:\\Users\\u\\AppData\\Local\\wa\\hub.addr",
      sidecarEndpoint: "C:\\Users\\u\\AppData\\Local\\wa\\sidecar.addr",
      hubProbe: async () => ({ connected: true, send_allowed: true }),
      sidecarProbe: async () => ({ connected: true }),
      now: () => Date.parse("2026-01-02T00:00:00Z"),
    }
    // The same files are a real failure on a POSIX system.
    const unix = await runDoctor({ ...opts, platform: "linux" })
    const unixByName = new Map(unix.checks.map((c) => [c.name, c]))
    assert.equal(unixByName.get("state_dir")?.status, "fail")
    assert.equal(unixByName.get("token_file")?.status, "fail")
    // On Windows the modes do not exist, so there is nothing to fail.
    const win = await runDoctor({ ...opts, platform: "win32" })
    const winByName = new Map(win.checks.map((c) => [c.name, c]))
    assert.equal(winByName.get("state_dir")?.status, "pass")
    assert.equal(winByName.get("token_file")?.status, "pass")
    assert.equal(winByName.get("session_db")?.status, "pass")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor reports pass/warn/fail with injected probes", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubEndpoint: "/tmp/no-hub.addr",
      sidecarEndpoint: "/tmp/no-sidecar.addr",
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
    assert.ok(!auditOut.includes("15550000003"), "phone leaked")
    assert.ok(!auditOut.includes("+1 555"), "phone prefix leaked")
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

// The facts the hub really sends. The `status` reply carries the live link
// state: `paired` says whether the session store holds a linked device, and
// `logged_out` says WhatsApp dropped the link. A sidecar that was restarted
// after the logout never sees the logout again, so `paired: false` is the
// fact that survives a restart.
const HUB_STATUS_LOGGED_OUT = {
  connected: false,
  send_allowed: false,
  profile: "human",
  logged_out: true,
  sidecar: "up",
  reason: "WhatsApp logged this device out",
  action: "run `wa pair`",
  state: "logged_out",
  paired: false,
}

const HUB_STATUS_NOT_LINKED = {
  connected: false,
  send_allowed: false,
  profile: "human",
  logged_out: false,
  sidecar: "up",
  reason: "the sidecar is up but no device is linked yet",
  action: "run `wa pair`",
  state: "logged_out",
  paired: false,
}

const HUB_STATUS_LINKED = {
  connected: true,
  send_allowed: true,
  profile: "human",
  logged_out: false,
  sidecar: "connected",
  state: "ready",
  paired: true,
}

/** Every line that talks about the device, so one line cannot contradict another. */
function deviceLines(report: { checks: { name: string; status: string; detail: string }[] }): string[] {
  return report.checks
    .filter((c) => c.name === "device" || c.name === "sidecar" || c.name === "onboard" || c.name === "warmup")
    .map((c) => `${c.name}: ${c.detail}`)
}

test("runDoctor device check: a logged-out device fails and names the command that works", async () => {
  const dir = tmp()
  try {
    // The state of the owner's machine: the install was linked once, so a
    // session.db and an onboard.json are there and `wa pair` refuses.
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => ({ ...HUB_STATUS_LOGGED_OUT }),
      sidecarProbe: async () => ({ connected: false, paired: false }),
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("device")?.status, "fail")
    assert.match(byName.get("device")?.detail ?? "", /WhatsApp logged this device out/)
    // The last words are the command that fixes it, and `wa pair` is refused
    // on an install that was linked before.
    assert.match(byName.get("device")?.detail ?? "", /Next: .*wa pair --force.*$/)
    assert.equal(report.facts.logged_out, true)
    assert.equal(report.facts.paired, false)
    // No other line claims a live link.
    for (const line of deviceLines(report)) {
      assert.ok(!line.includes("linked and not logged out"), `a line claims the device is linked: ${line}`)
      assert.ok(!line.includes("warmup day"), `a line counts a warmup for a link that is gone: ${line}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor device check: a device that was linked once and lost its link fails and names the command that works", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => ({ ...HUB_STATUS_NOT_LINKED }),
      sidecarProbe: async () => ({ connected: false, paired: false }),
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    // The record says a device was linked once and the live fact says none
    // is linked now: the link is gone, and only the user can fix it.
    assert.equal(byName.get("device")?.status, "fail")
    assert.match(byName.get("device")?.detail ?? "", /the link is gone/)
    assert.match(byName.get("device")?.detail ?? "", /Next: .*wa pair --force.*$/)
    assert.equal(report.facts.link_state, "was_linked")
    // The doctor's logged_out is the same fact as the health state's
    // logged_out: there is no linked session.
    assert.equal(report.facts.logged_out, true)
    assert.equal(report.facts.paired, false)

    // The sidecar line agrees with the device line, and the warmup line does
    // not count a window for a link that does not exist.
    assert.match(byName.get("sidecar")?.detail ?? "", /no device is linked/)
    assert.match(byName.get("sidecar")?.detail ?? "", /Next: /)
    assert.match(byName.get("warmup")?.detail ?? "", /warmup starts with the next link/)
    assert.ok(!(byName.get("warmup")?.detail ?? "").includes("warmup day"))
    // The onboard line is a record, not a state.
    assert.match(byName.get("onboard")?.detail ?? "", /record of the install/)
    for (const line of deviceLines(report)) {
      assert.ok(!line.includes("linked and not logged out"), `a line claims the device is linked: ${line}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor device check: a linked device passes and the warmup counts from the link", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => ({ ...HUB_STATUS_LINKED }),
      sidecarProbe: async () => ({ connected: true, paired: true }),
      now: () => Date.parse("2026-01-02T00:00:00Z"),
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("device")?.status, "pass")
    assert.equal(byName.get("device")?.detail, "linked and not logged out")
    assert.equal(report.facts.logged_out, false)
    assert.equal(report.facts.paired, true)
    // The warmup counts from the link, and the onboard line is not apologetic
    // about a link that is live.
    assert.match(byName.get("warmup")?.detail ?? "", /warmup day \d of 2/)
    assert.ok(!(byName.get("onboard")?.detail ?? "").includes("not of a live link"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the doctor's facts carry the live link state", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    // Linked: the fact is true.
    let report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => ({ ...HUB_STATUS_LINKED }),
      sidecarProbe: async () => ({ connected: true, paired: true }),
    })
    assert.equal(report.facts.paired, true)
    assert.ok("paired" in report.facts, "the facts do not carry the live link state")

    // Not linked: the fact is false, not missing.
    report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => ({ ...HUB_STATUS_NOT_LINKED }),
      sidecarProbe: async () => ({ connected: false, paired: false }),
    })
    assert.equal(report.facts.paired, false)

    // Nothing knows: the fact is null, not a guess.
    report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => {
        throw new Error("down")
      },
      sidecarProbe: async () => {
        throw new Error("down")
      },
    })
    assert.equal(report.facts.paired, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor device check: a fresh install that was never paired warns and names `wa pair`", async () => {
  const dir = tmp()
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const report = await runDoctor({
      stateDir: dir,
      sessionDb: join(dir, "session.db"),
      auditPath: join(dir, "audit.jsonl"),
      hubProbe: async () => ({ connected: false, send_allowed: false, logged_out: false, paired: false }),
      sidecarProbe: async () => ({ connected: false, paired: false }),
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("device")?.status, "warn")
    // Nothing is on disk, so plain `wa pair` works and `--force` is noise.
    assert.match(byName.get("device")?.detail ?? "", /not paired yet/)
    assert.match(byName.get("device")?.detail ?? "", /Next: run `wa pair`$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor device check: when nothing answers the state is unknown and the record is named as the fallback", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      hubProbe: async () => {
        throw new Error("down")
      },
      sidecarProbe: async () => {
        throw new Error("down")
      },
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    // Nothing knows whether a device is linked right now, so the state is
    // unknown: nothing claims a device was logged out.
    assert.equal(report.facts.link_state, "unknown")
    assert.equal(report.facts.logged_out, false)
    const detail = byName.get("device")?.detail ?? ""
    assert.equal(byName.get("device")?.status, "warn")
    assert.match(detail, /device state unknown/)
    // The fallback is named, with where it is: the record says a device was
    // linked once, so the repair is the forced pair.
    assert.match(detail, /onboarding record \(.*onboard\.json\)/)
    assert.match(detail, /wa pair --force/)
    // The last words are still the command that fixes the state.
    assert.match(detail, /Next: .*$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor tells the three sidecar failures apart and names the repair", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const endpoint = join(dir, "sidecar.addr")

    // The sidecar does not answer and its endpoint file is gone.
    let report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      sidecarEndpoint: endpoint,
      hubProbe: async () => ({ connected: false, send_allowed: false }),
      sidecarProbe: async () => {
        throw new Error("connect ENOENT")
      },
      sidecarHolderProbe: () => ({ pid: 4242, command: "wa-sidecar serve --addr-file " + endpoint }),
    })
    let byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("sidecar")?.status, "warn")
    assert.equal(report.facts.sidecar_state, "unreachable")
    assert.equal(report.facts.sidecar_pid, 4242)
    assert.match(byName.get("sidecar")?.detail ?? "", /nothing answers at/)
    assert.match(byName.get("sidecar")?.detail ?? "", /4242/)
    assert.match(byName.get("sidecar")?.detail ?? "", /Next: wa sidecar restart$/)

    // The sidecar answers but no device is linked: the repair is a pairing.
    report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      sidecarEndpoint: endpoint,
      hubProbe: async () => ({ connected: false, send_allowed: false }),
      sidecarProbe: async () => ({ connected: false, paired: false }),
    })
    byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("sidecar")?.status, "warn")
    assert.match(byName.get("sidecar")?.detail ?? "", /no device is linked/)
    // The pairing command has to be one that runs: this install was linked
    // once, so `wa pair` refuses and `--force` is the command.
    assert.match(byName.get("sidecar")?.detail ?? "", /Next: .*wa pair --force.*$/)

    // The sidecar answers but WhatsApp is not connected.
    report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      sidecarEndpoint: endpoint,
      hubProbe: async () => ({ connected: false, send_allowed: false }),
      sidecarProbe: async () => ({ connected: false, paired: true }),
    })
    byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("sidecar")?.status, "warn")
    assert.equal(report.facts.sidecar_state, "up")
    assert.match(byName.get("sidecar")?.detail ?? "", /sidecar is fine, the phone link is not/)
    assert.match(byName.get("sidecar")?.detail ?? "", /Next: wa sidecar restart$/)

    // Everything is fine.
    report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      sidecarEndpoint: endpoint,
      hubProbe: async () => ({ connected: true, send_allowed: true }),
      sidecarProbe: async () => ({ connected: true, paired: true }),
    })
    byName = new Map(report.checks.map((c) => [c.name, c]))
    assert.equal(byName.get("sidecar")?.status, "pass")
    assert.equal(report.facts.sidecar_state, "connected")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a logged-out device is named as logged out on every line that talks about the link", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const endpoint = join(dir, "sidecar.addr")

    // The hub and the sidecar both say the device was logged out.
    const report = await runDoctor({
      stateDir: dir,
      sessionDb,
      auditPath: audit,
      sidecarEndpoint: endpoint,
      hubProbe: async () => ({ connected: false, send_allowed: false, logged_out: true, paired: false }),
      sidecarProbe: async () => ({ connected: false, paired: false, loggedOut: true }),
    })
    const byName = new Map(report.checks.map((c) => [c.name, c]))

    // The sidecar line says the sharper thing, so the two lines do not read
    // as two different problems.
    assert.match(byName.get("sidecar")?.detail ?? "", /WhatsApp logged this device out/)
    assert.doesNotMatch(byName.get("sidecar")?.detail ?? "", /no device is linked/)

    // The device line fails, and names the command that works.
    assert.equal(byName.get("device")?.status, "fail")
    assert.match(byName.get("device")?.detail ?? "", /Next: .*wa pair --force.*$/)

    // The facts carry the live state.
    assert.equal(report.facts.logged_out, true)
    assert.equal(report.facts.paired, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("runDoctor tells the five endpoint states apart and names the repair", async () => {
  const dir = tmp()
  try {
    const { sessionDb, audit } = seedState(dir)
    const hubEndpoint = join(dir, "hub.addr")
    const sidecarEndpoint = join(dir, "sidecar.addr")

    const states: EndpointStateKind[] = ["missing", "unreadable", "published", "refused", "alive"]
    for (const kind of states) {
      const report = await runDoctor({
        stateDir: dir,
        sessionDb,
        auditPath: audit,
        hubEndpoint,
        sidecarEndpoint,
        endpointProbe: async (path) => fakeEndpoint(kind, path, "because"),
        sidecarEndpointProbe: async (path) => fakeEndpoint(kind, path, "because"),
        hubProbe: async () => ({ connected: true, send_allowed: true }),
        sidecarProbe: async () => ({ connected: true, paired: true }),
      })
      const byName = new Map(report.checks.map((c) => [c.name, c]))
      assert.equal(report.facts.hub_endpoint_state, kind, `the hub endpoint state is not ${kind}`)
      assert.equal(report.facts.sidecar_endpoint_state, kind, `the sidecar endpoint state is not ${kind}`)
      const hub = byName.get("hub_endpoint")
      const sidecar = byName.get("sidecar_endpoint")
      assert.ok(hub, "the doctor has no hub_endpoint check")
      assert.ok(sidecar, "the doctor has no sidecar_endpoint check")
      // Every state says what it is and how to repair it, except the one
      // that needs no repair.
      assert.match(hub?.detail ?? "", new RegExp(endpointWords[kind]))
      assert.match(sidecar?.detail ?? "", new RegExp(endpointWords[kind]))
      if (kind === "alive") {
        assert.equal(hub?.status, "pass")
        assert.equal(sidecar?.status, "pass")
        assert.ok(!(hub?.detail ?? "").includes("Next:"), "a healthy endpoint names no repair")
      } else {
        assert.equal(hub?.status, "warn")
        assert.equal(sidecar?.status, "warn")
        assert.match(hub?.detail ?? "", /Next: /)
        assert.match(sidecar?.detail ?? "", /Next: /)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const endpointWords: Record<EndpointStateKind, string> = {
  missing: /no endpoint published at/,
  unreadable: /the endpoint file .* cannot be read/,
  published: /nothing answering/,
  refused: /the transport token was refused/,
  alive: /answering/,
}

test("every warn and fail of the doctor ends with the command that fixes it", async () => {
  const dir = tmp()
  try {
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    writeFileSync(join(dir, "human.token"), "tok\n", { mode: 0o644 })
    writeFileSync(join(dir, "session.db"), "fake", { mode: 0o644 })
    const report = await runDoctor({
      stateDir: dir,
      sessionDb: join(dir, "session.db"),
      auditPath: join(dir, "audit.jsonl"),
      sidecarEndpoint: join(dir, "gone.addr"),
      hubProbe: async () => {
        throw new Error("down")
      },
      sidecarProbe: async () => {
        throw new Error("down")
      },
    })
    for (const check of report.checks) {
      if (check.status === "pass") continue
      assert.match(
        check.detail,
        /Next: [a-z`]/,
        `check ${check.name} does not name the next command: ${check.detail}`,
      )
    }
    const byName = new Map(report.checks.map((c) => [c.name, c]))
    // The doctor says where the device keys really live.
    assert.match(byName.get("state_dir")?.detail ?? "", /session\.db/)
    assert.equal(byName.get("session_db")?.status, "warn")
    assert.match(byName.get("session_db")?.detail ?? "", /mode 644/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
