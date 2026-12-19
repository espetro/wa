// The process ownership rule for the sidecar.
//
// Nothing may signal a process wa did not start. The sidecar wa spawned is
// recorded in a pid file, and the command line of that pid has to prove that
// it is a wa sidecar on our endpoint before anything is signalled.

import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { looksLikeWaSidecar, readSidecarPid, sidecarHolder } from "../../src/cli/sidecar.ts"

const ENDPOINT = "/state/wa/sidecar.addr"

test("the sidecar identity is the endpoint file and the serve command", async () => {
  assert.equal(
    await looksLikeWaSidecar(
      123,
      ENDPOINT,
      `/state/bin/wa-sidecar serve --session-db /state/session.db --addr-file ${ENDPOINT}`,
    ),
    true,
  )
  // A sidecar of another installation: another endpoint file.
  assert.equal(
    await looksLikeWaSidecar(123, ENDPOINT, "/state/bin/wa-sidecar serve --addr-file /other/sidecar.addr"),
    false,
  )
  // Another program entirely.
  assert.equal(await looksLikeWaSidecar(123, ENDPOINT, "/usr/local/bin/node /srv/app.js"), false)
  // The pair command is not a sidecar that serves the endpoint.
  assert.equal(
    await looksLikeWaSidecar(123, ENDPOINT, "/state/bin/wa-sidecar pair --phone +15550000001"),
    false,
  )
  // A pid that cannot be read.
  assert.equal(await looksLikeWaSidecar(0, ENDPOINT, null), false)
})

test("the pid file names the sidecar wa spawned", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-pid-"))
  const prev = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = dir
  try {
    assert.equal(readSidecarPid(), null)
    mkdirSync(join(dir, "wa"), { recursive: true })
    writeFileSync(join(dir, "wa", "sidecar.pid"), "4242\n", { mode: 0o600 })
    assert.equal(readSidecarPid(), 4242)
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prev
  }
})

test("a live process that is not a wa sidecar is never a holder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-pid-"))
  const prev = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = dir
  try {
    mkdirSync(join(dir, "wa"), { recursive: true })
    writeFileSync(join(dir, "wa", "sidecar.pid"), `${process.pid}\n`, { mode: 0o600 })
    assert.equal(await sidecarHolder(), null)
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prev
  }
})

test("a wa sidecar on our endpoint is a holder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-pid-"))
  const prev = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = dir
  const endpoint = join(dir, "wa", "sidecar.addr")
  mkdirSync(join(dir, "wa"), { recursive: true })
  // A process whose command line names the sidecar binary, the serve command
  // and our endpoint file: that is what wa spawned looks like.
  const child = spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 10000)", "wa-sidecar", "serve", "--addr-file", endpoint],
    { stdio: "ignore" },
  )
  try {
    writeFileSync(join(dir, "wa", "sidecar.pid"), `${child.pid}\n`, { mode: 0o600 })
    const holder = await sidecarHolder(endpoint)
    assert.ok(holder, "the sidecar wa spawned is not recognised as a holder")
    assert.equal(holder.pid, child.pid)
  } finally {
    child.kill("SIGKILL")
    if (prev === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prev
  }
})
