import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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
    WA_SOCKET: join(dir, "no-hub.sock"),
    WA_SIDECAR_SOCKET: join(dir, "no-sidecar.sock"),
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

test("wa pair refuses when a session already exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-cli-pair-"))
  try {
    writeFileSync(join(dir, "session.db"), "fake")
    const res = await runCli(["pair", "--phone", "+34612345678"], {
      ...fakeEnv(dir),
      WA_SIDECAR_BIN: join(dir, "definitely-missing-binary"),
    })
    assert.equal(res.code, 1)
    assert.match(res.stderr, /refusing to re-pair/)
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
    const res = await runCli(["pair", "--phone", "+34612345678"], env)
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stderr, /enter code FAKE-CODE-1/)
    assert.match(res.stderr, /pair: done/)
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
