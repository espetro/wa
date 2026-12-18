#!/usr/bin/env node
import { existsSync, mkdtempSync } from "node:fs"
import { dirname, join } from "node:path"
import { OUT, ROOT, execute, isolatedEnv, removeTree, writeJson } from "./release-diagnostics/common.mjs"
import { buildHost, captureWarnings, copySemantics, keyOrder } from "./release-diagnostics/compiler.mjs"
import { capabilityContract } from "./release-diagnostics/contracts.mjs"
import { pidValidation, unknownCommandTrace } from "./release-diagnostics/processes.mjs"
import { nativeTui } from "./release-diagnostics/native-tui.mjs"

const args = process.argv.slice(2)
const selected = args.includes("--step") ? args[args.indexOf("--step") + 1] : "all"
const available = ["build", "warnings", "copy", "key-order", "capabilities", "pid", "unknown", "tui"]
const steps = selected === "all" ? available : selected.split(",")
if (steps.some((step) => !available.includes(step)) || steps.length === 0) {
  console.error(`usage: node scripts/release-diagnostics.mjs [--step all|${available.join("|")}|comma,separated]`)
  process.exit(2)
}

const goRoot = await execute("go", ["env", "GOROOT"], { timeoutMs: 10000 }).then((result) => result.stdout.trim()).catch(() => "")
const path = [dirname(process.execPath), goRoot ? join(goRoot, "bin") : null, process.env.PATH].filter(Boolean).join(":")
// macOS Unix socket paths are short; keep ephemeral runtime roots under /tmp.
const runRoot = mkdtempSync("/tmp/wa-rd-")
Object.assign(process.env, isolatedEnv(runRoot, { PATH: path }))
const results = []
const startedAt = new Date().toISOString()

try {
  for (const step of steps) {
    const started = Date.now()
    console.log(`[release-diagnostics] ${step}`)
    try {
      let value
      if (step === "build") value = await buildHost()
      else if (step === "warnings") value = await captureWarnings()
      else if (step === "copy") value = await copySemantics()
      else if (step === "key-order") value = await keyOrder()
      else if (step === "capabilities") value = await capabilityContract()
      else if (step === "pid") value = await pidValidation()
      else if (step === "unknown") value = await unknownCommandTrace()
      else if (step === "tui") value = await nativeTui()
      results.push({ step, result: "passed", durationMs: Date.now() - started, artifact: typeof value === "string" ? value : null })
    } catch (error) {
      results.push({ step, result: "failed", durationMs: Date.now() - started, error: error.stack ?? String(error), resultArtifact: error.result ? { code: error.result.code, stdout: error.result.stdout, stderr: error.result.stderr } : null })
      throw error
    }
  }
} finally {
  const failed = results.some((result) => result.result === "failed")
  const summary = {
    result: failed ? "failed" : "success",
    startedAt,
    finishedAt: new Date().toISOString(),
    repository: ROOT,
    binary: process.env.WA_RELEASE_BINARY ?? join(ROOT, "dist", "wa-observability"),
    binaryExists: existsSync(process.env.WA_RELEASE_BINARY ?? join(ROOT, "dist", "wa-observability")),
    isolation: {
      HOME: process.env.HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      WA_SOCKET: process.env.WA_SOCKET,
      WA_SIDECAR_SOCKET: process.env.WA_SIDECAR_SOCKET,
      WA_SESSION_DB: process.env.WA_SESSION_DB,
    },
    steps: results,
  }
  const summaryPath = writeJson("summary.json", summary)
  removeTree(runRoot)
  console.log(`[release-diagnostics] ${summary.result}: ${summaryPath}`)
  if (failed) process.exitCode = 1
}
