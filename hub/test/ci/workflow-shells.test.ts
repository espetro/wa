// The workflow shell gate has to catch what it says it catches.
//
// A step without a "shell:" key runs under the runner's default shell: bash
// on Linux and macOS, PowerShell on Windows. A step whose body is bash dies
// on the first line on a Windows runner, and it died on the v0.2.0 tag,
// where nothing had looked at the shape.
//
// This test runs scripts/check-workflow-shells.mjs against the workflows in
// this repository, which have to pass, and against two broken fixtures, which
// have to fail: a Windows step running bash without saying so, and a pull
// request workflow whose copy of the release version step has drifted away
// from the release one.

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..", "..", "..")
const gate = join(repoRoot, "scripts", "check-workflow-shells.mjs")

function runGate(paths: string[]) {
  const result = spawnSync(process.execPath, [gate, ...paths], { encoding: "utf8" })
  return { code: result.status ?? 1, out: `${result.stdout}${result.stderr}` }
}

/** A workflow with a windows job whose step runs bash without saying so. */
const BROKEN_WINDOWS = `name: broken
on:
  push:
jobs:
  windows:
    runs-on: windows-latest
    steps:
      - name: Compute the release version
        run: |
          set -euo pipefail
          echo "VERSION=\${GITHUB_REF_NAME#v}" >> "\$GITHUB_ENV"
`

/** The same workflow, with the step written for the shell it runs under. */
const FIXED_WINDOWS = `name: fixed
on:
  push:
jobs:
  windows:
    runs-on: windows-latest
    steps:
      - name: Compute the release version
        shell: pwsh
        run: |
          $version = $env:GITHUB_REF_NAME -replace '^v', ''
          Write-Host $version
`

test("the workflows in this repository pass the shell gate", () => {
  const result = runGate([join(repoRoot, ".github", "workflows")])
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /workflow shell gate passed/)
})

test("a windows step running bash without a shell fails the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-shell-gate-"))
  const file = join(dir, "broken.yml")
  writeFileSync(file, BROKEN_WINDOWS)

  const result = runGate([file])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /broken\.yml/)
  assert.match(result.out, /Compute the release version/)
  assert.match(result.out, /pipefail/)
  assert.match(result.out, /pwsh/)
})

test("a windows step that names its shell passes the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-shell-gate-"))
  const file = join(dir, "fixed.yml")
  writeFileSync(file, FIXED_WINDOWS)

  const result = runGate([file])
  assert.equal(result.code, 0, result.out)
})

test("a pull request workflow that does not prove the release step fails the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-shell-gate-"))
  // The release workflow has the step, the pull request workflow does not.
  writeFileSync(join(dir, "release.yml"), FIXED_WINDOWS)
  writeFileSync(join(dir, "ci.yml"), `name: ci
on:
  push:
jobs:
  windows:
    runs-on: windows-latest
    steps:
      - name: something else
        shell: pwsh
        run: |
          Write-Host "hello"
`)

  const result = runGate([dir])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /no step proves the release version step on a Windows runner/)
})

test("a pull request workflow whose copy of the release step drifted fails the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-shell-gate-"))
  const body = `          $version = $env:GITHUB_REF_NAME -replace '^v', ''
`
  writeFileSync(join(dir, "release.yml"), FIXED_WINDOWS)
  writeFileSync(
    join(dir, "ci.yml"),
    `name: ci
on:
  push:
jobs:
  windows:
    runs-on: windows-latest
    steps:
      - name: Compute the release version, as the release job runs it
        shell: pwsh
        run: |
${body}`,
  )

  const result = runGate([dir])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /does not run the body of/)
})

test("a proof that runs the release body and checks nothing fails the gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-shell-gate-"))
  writeFileSync(join(dir, "release.yml"), FIXED_WINDOWS)
  writeFileSync(
    join(dir, "ci.yml"),
    `name: ci
on:
  push:
jobs:
  windows:
    runs-on: windows-latest
    steps:
      - name: Compute the release version, as the release job runs it
        shell: pwsh
        run: |
          $version = $env:GITHUB_REF_NAME -replace '^v', ''
          Write-Host $version
`,
  )

  const result = runGate([dir])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /and nothing else/)
})
