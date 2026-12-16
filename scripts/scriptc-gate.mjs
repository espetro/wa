#!/usr/bin/env node
// Scriptc static-coverage ratchet.
//
// The shipped artifact is a native binary, not a Node program: anything
// scriptc cannot lower statically (a Node island, a dynamic-tier demotion on
// a hot path) is a place where the native binary can behave differently from
// Node. This gate fails when the static tier regresses.
//
// Usage:
//   node scripts/scriptc-gate.mjs            check against the baseline
//   node scripts/scriptc-gate.mjs --update   rewrite the baseline

import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const HUB = join(ROOT, "hub")
const BASELINE = join(ROOT, "scripts", "scriptc-coverage-baseline.json")
const ENTRY = join(HUB, "src", "cli", "main.ts")
const UPDATE = process.argv.includes("--update")

function scriptcVersion() {
  try {
    return execFileSync("scriptc", ["--version"], { encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

function coverage() {
  const out = execFileSync("scriptc", ["coverage", ENTRY], { encoding: "utf8", cwd: HUB })
  const analyzed = /statements analyzed\s+(\d+)/.exec(out)
  const staticCount = /compile statically\s+(\d+)/.exec(out)
  const dynamic = /in dynamic tier\s+(\d+)/.exec(out)
  const islands = /npm package compilation:([\s\S]*?)(?:\n\s*\n|$)/.exec(out)
  const islandLines = (islands?.[1] ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("npm package"))
  return {
    version: scriptcVersion(),
    statementsAnalyzed: analyzed ? Number(analyzed[1]) : 0,
    compileStatically: staticCount ? Number(staticCount[1]) : 0,
    dynamicTier: dynamic ? Number(dynamic[1]) : 0,
    npmPackages: islandLines,
  }
}

const current = coverage()
console.log(JSON.stringify(current, null, 2))

if (UPDATE) {
  writeFileSync(BASELINE, JSON.stringify(current, null, 2) + "\n")
  console.log("baseline updated")
  process.exit(0)
}

const baseline = JSON.parse(readFileSync(BASELINE, "utf8"))
const problems = []

if (current.compileStatically < baseline.compileStatically) {
  problems.push(
    `static statements fell: ${baseline.compileStatically} -> ${current.compileStatically}`,
  )
}
if (current.dynamicTier > baseline.dynamicTier) {
  problems.push(`dynamic-tier statements grew: ${baseline.dynamicTier} -> ${current.dynamicTier}`)
}
if (current.npmPackages.length > baseline.npmPackages.length) {
  problems.push(
    `npm package islands grew: ${baseline.npmPackages.length} -> ${current.npmPackages.length}`,
  )
}
if (current.version !== baseline.version) {
  console.log(`note: scriptc version ${baseline.version} -> ${current.version}`)
}

if (problems.length > 0) {
  console.error("scriptc coverage gate failed:")
  for (const p of problems) console.error(`  - ${p}`)
  console.error("refresh deliberately with: node scripts/scriptc-gate.mjs --update")
  process.exit(1)
}
console.log("scriptc coverage gate passed")
