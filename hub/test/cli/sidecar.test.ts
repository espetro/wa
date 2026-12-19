import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  looksLikeWaSidecar,
  readSidecarPid,
  repairSidecar,
  sidecarHolder,
  sidecarPidFile,
} from "../../src/cli/sidecar.ts"
import { sidecarAddrPath } from "../../src/sidecar/addr.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-sidecar-cli-"))
}

async function withState<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = tmp()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = dir
  mkdirSync(join(dir, "wa"), { recursive: true, mode: 0o700 })
  try {
    return await fn(dir)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

test("looksLikeWaSidecar only accepts a wa sidecar serving our endpoint", async () => {
  const ep = "/tmp/wa-501/sidecar.addr"
  assert.equal(
    await looksLikeWaSidecar(10, ep, `/opt/wa/bin/wa-sidecar serve --addr-file ${ep} --session-db /x`),
    true,
  )
  assert.equal(await looksLikeWaSidecar(10, ep, `/opt/wa/bin/wa-sidecar serve --addr-file /other.addr`), false)
  assert.equal(await looksLikeWaSidecar(10, ep, `/usr/bin/sleep 100 ${ep}`), false)
  assert.equal(await looksLikeWaSidecar(10, ep, `/opt/wa/bin/wa-sidecar pair --addr-file ${ep}`), false)
  assert.equal(await looksLikeWaSidecar(0, ep, "wa-sidecar serve"), false)
})

test("sidecarHolder ignores a pid file that names a process that is not ours", async () => {
  await withState(async (dir) => {
    mkdirSync(join(dir, "wa"), { recursive: true, mode: 0o700 })
    // A live pid of this test process, but not a sidecar.
    writeFileSync(sidecarPidFile(), `${process.pid}\n`)
    assert.equal(readSidecarPid(), process.pid)
    assert.equal(await sidecarHolder(join(dir, "wa", "sidecar.addr")), null)
  })
})

test("sidecarHolder ignores a stale pid file", async () => {
  await withState(async () => {
    writeFileSync(sidecarPidFile(), "999999\n")
    assert.equal(await sidecarHolder("/tmp/wa-501/sidecar.addr"), null)
  })
})

test("the sidecar repair refuses to kill a process it did not start", async () => {
  await withState(async () => {
    // This test process is alive and holds the pid file, but it is not a wa
    // sidecar: wa must report it instead of signalling it.
    writeFileSync(sidecarPidFile(), `${process.pid}\n`)
    const epFile = sidecarAddrPath()
    const repair = await repairSidecar({ endpointFile: epFile, waitMs: 200 })
    assert.equal(repair.ok, false)
    assert.equal(repair.pid, process.pid)
    assert.match(repair.message, /not a wa sidecar/)
    assert.match(repair.message, /kill /)
    // The process is still alive: wa did not signal it.
    assert.doesNotThrow(() => process.kill(process.pid, 0))
  })
})