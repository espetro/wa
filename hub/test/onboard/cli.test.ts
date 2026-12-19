import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<RunResult> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8")
    })
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8")
    })
    child.on("close", (code) => resolveRun({ code: code ?? -1, stdout, stderr }))
  })
}

function fakeEnv(dir: string): Record<string, string> {
  return {
    XDG_STATE_HOME: join(dir, "state"),
    XDG_RUNTIME_DIR: join(dir, "runtime"),
    XDG_CONFIG_HOME: join(dir, "config"),
    WA_HUB_ADDR: join(dir, "no-hub.addr"),
    WA_SIDECAR_ADDR: join(dir, "no-sidecar.addr"),
    WA_SESSION_DB: join(dir, "session.db"),
    WA_TOKEN: "test-token",
  }
}

test("wa pair requires --phone in code mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-pair-"))
  try {
    const res = await runCli(["pair"], fakeEnv(dir))
    assert.equal(res.code, 1)
    assert.match(res.stderr, /--phone/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa pair does not refuse over a store file that holds no device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-pair-"))
  try {
    writeFileSync(join(dir, "session.db"), "fake")
    const res = await runCli(["pair", "--phone", "+15550000001"], {
      ...fakeEnv(dir),
      WA_SIDECAR_BIN: join(dir, "definitely-missing-binary"),
    })
    // The store file is not evidence of a device: every sidecar start
    // creates it, so a fresh install has one and no device. The pairing
    // proceeds and fails on the missing binary, which is a different
    // failure than the refusal.
    assert.ok(!/refusing to re-pair/.test(res.stderr), res.stderr)
    assert.ok(!/never re-pairs on its own/.test(res.stderr), res.stderr)
    assert.match(res.stderr, /pairing failed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa pair refuses when the install was linked once and names the command that works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-pair-"))
  try {
    const state = join(dir, "state", "wa")
    mkdirSync(state, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(state, "onboard.json"),
      JSON.stringify({
        linkedAt: "2026-01-01T00:00:00Z",
        identity: { os: "macOS", browser: "wa" },
        version: "test",
      }),
    )
    const res = await runCli(["pair", "--phone", "+15550000001"], {
      ...fakeEnv(dir),
      WA_SIDECAR_BIN: join(dir, "definitely-missing-binary"),
    })
    assert.equal(res.code, 1)
    assert.match(res.stderr, /wa never re-pairs on its own/)
    // The refusal names the command that works, the same one the doctor and
    // the status name.
    assert.match(res.stderr, /wa pair --force/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa pair drives a fake pair binary end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-pair-"))
  try {
    const bin = join(dir, "fakepair")
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'echo "connected, requesting pairing code…" >&2',
        'echo "pairing code: FAKE-CODE-1"',
        'echo "paired as fake-device"',
        'echo "success"',
        'echo "session bytes" > "$WA_SESSION_DB"',
        "exit 0",
      ].join("\n"),
    )
    chmodSync(bin, 0o755)
    const env = { ...fakeEnv(dir), WA_SIDECAR_BIN: bin }
    const res = await runCli(["pair", "--phone", "+15550000001"], env)
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stderr, /enter code FAKE-CODE-1/)
    assert.match(res.stderr, /pair: done/)
    // The pair tells the owner what to do next.
    assert.match(res.stderr, /next: run `wa (daemon start|tui)`/)
    const ob = JSON.parse(readFileSync(join(dir, "state", "wa", "onboard.json"), "utf8"))
    assert.equal(ob.identity.browser, "Chrome")
    assert.ok(ob.linkedAt)
    // backup of session.db exists under state/wa/backups
    const backups = join(dir, "state", "wa", "backups")
    assert.ok(existsSync(backups))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa pair --qr renders a scannable QR code in the terminal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-qr-"))
  try {
    const bin = join(dir, "fakepair")
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'echo "qr: 2@ABCDEF,QR-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD"',
        'echo "paired as fake-device"',
        'echo "success"',
        "exit 0",
      ].join("\n"),
    )
    chmodSync(bin, 0o755)
    const res = await runCli(["pair", "--qr"], { ...fakeEnv(dir), WA_SIDECAR_BIN: bin })
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stderr, /scan the QR code/)
    // the QR is drawn as half blocks, not printed as a raw payload string
    assert.ok(res.stderr.includes("▀"), "expected a rendered QR code")
    assert.ok(!/QR-PAYLOAD-PAYLOAD/.test(res.stderr.replace(/.*2@ABCDEF.*\n/, "")), "raw payload leaked")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa pair --force replaces an existing session instead of reusing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-force-"))
  try {
    const bin = join(dir, "fakepair")
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'echo "paired as fake-device"',
        'echo "success"',
        'echo "new session bytes" > "$WA_SESSION_DB"',
        "exit 0",
      ].join("\n"),
    )
    chmodSync(bin, 0o755)
    const sessionDb = join(dir, "session.db")
    writeFileSync(sessionDb, "old session bytes")
    const env = { ...fakeEnv(dir), WA_SIDECAR_BIN: bin }
    const res = await runCli(["pair", "--phone", "+15550001111", "--force"], env)
    assert.equal(res.code, 0, res.stderr)
    // the new session replaced the old one
    assert.equal(readFileSync(sessionDb, "utf8").trim(), "new session bytes")
    // and the old one is kept aside, not deleted
    const kept = readdirSync(dir).filter((f) => f.startsWith("session.db.replaced-"))
    assert.equal(kept.length, 1)
    assert.equal(readFileSync(join(dir, kept[0] as string), "utf8"), "old session bytes")
    // the old session is also in the backups
    const backups = join(dir, "state", "wa", "backups")
    assert.ok(existsSync(backups))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa doctor prints checks and writes a scrubbed bundle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-doctor-"))
  try {
    const bundle = join(dir, "bundle")
    const res = await runCli(["doctor", "--bundle", bundle], fakeEnv(dir))
    assert.equal(res.code, 0, res.stderr)
    // piped stdout is JSON mode: one object with the check list
    const parsed = JSON.parse(res.stdout)
    assert.ok(Array.isArray(parsed.checks))
    assert.ok(parsed.checks.every((c: { status: string }) => ["pass", "warn", "fail"].includes(c.status)))
    assert.ok(existsSync(join(bundle, "report.json")))
    // JSON mode keeps the legacy flat keys
    const resJson = await runCli(["doctor", "--json"], fakeEnv(dir))
    const parsedJson = JSON.parse(resJson.stdout)
    assert.equal(parsedJson.hub_reachable, false)
    assert.equal(parsedJson.env_token_set, true)
    assert.ok(Array.isArray(parsedJson.checks))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa version prints the version of the build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-version-"))
  try {
    const res = await runCli(["version"], fakeEnv(dir))
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout.trim(), /^wa \S+$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("wa doctor names the sidecar failure and the command that repairs it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-doctor-sidecar-"))
  try {
    const res = await runCli(["doctor", "--json"], fakeEnv(dir))
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.sidecar_state, "unreachable")
    const sidecar = parsed.checks.find((c: { name: string }) => c.name === "sidecar")
    assert.ok(sidecar, "the doctor has no sidecar check")
    assert.equal(sidecar.status, "warn")
    assert.match(sidecar.detail, /Next: wa sidecar restart$/)
    // Every warn and fail names the command that fixes it.
    for (const c of parsed.checks) {
      if (c.status === "pass") continue
      assert.match(c.detail, /Next: /, `${c.name} does not name a next command: ${c.detail}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
