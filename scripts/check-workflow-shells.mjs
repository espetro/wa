#!/usr/bin/env node
// The shell a workflow step runs under.
//
// A step without a "shell:" key runs under the runner's default shell: bash
// on Linux and macOS, PowerShell on Windows. A step whose body is bash and
// whose runner is Windows therefore dies on its first line, and it dies on
// the tag, where nothing has looked at the shape yet. That is how the
// v0.2.0 release failed: the windows job wrote "set -euo pipefail" into a
// step with no shell, PowerShell read it as "Set-Variable -euo -pipefail",
// and the job died before it built anything.
//
// This gate reads every workflow in .github/workflows and fails when a step
// runs bash-only syntax under a shell that cannot run bash.
//
// It also holds the release and the pull request workflows to one form: the
// step that writes the release version has to exist in both, with the same
// body, and the copy in the pull request workflow has to run on Windows.
// That is the check that was missing: the windows job in ci.yml had no
// version step, so the shape the release used was never exercised before a
// tag existed.
//
// Usage:
//   node scripts/check-workflow-shells.mjs             check .github/workflows
//   node scripts/check-workflow-shells.mjs <path>...   check the given files or directories

import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * The syntax that only bash understands. A step that uses any of it has to
 * declare "shell: bash", because the runner's default shell on Windows is
 * PowerShell and PowerShell reads these as something else entirely.
 */
const BASH_ONLY = [
  { label: "set -e / -u / -o", re: /^[ \t]*set[ \t]+-(?:[A-Za-z]*[eu][A-Za-z]*|o[ \t])/m },
  { label: "pipefail", re: /\bpipefail\b/ },
  { label: "[[ ... ]]", re: /\[\[/ },
  { label: "${name#...} parameter expansion", re: /\$\{[A-Za-z_][A-Za-z0-9_]*[#%]/ },
  { label: "here-document or here-string", re: /<</ },
  { label: "export", re: /^[ \t]*export[ \t]+[A-Za-z_]/m },
  { label: "if [ ... ]", re: /^[ \t]*if[ \t]+\[/m },
  { label: "case ... in", re: /^[ \t]*case[ \t]+.*[ \t]+in[ \t]*$/m },
]

/** The step that writes the release version, and the copy that proves it. */
const RELEASE_VERSION_STEP = "Compute the release version"
const PROOF_VERSION_STEP = "Compute the release version, as the release job runs it"

function indentOf(line) {
  return line.length - line.trimStart().length
}

function stripQuotes(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    if ((first === '"' || first === "'") && trimmed[trimmed.length - 1] === first) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function isBlockScalar(value) {
  return /^[|>][+-]?\d*$/.test(value.trim())
}

/**
 * Reads the jobs and the steps out of a workflow.
 *
 * This is not a YAML parser and does not want to be one. It reads the part
 * of a workflow that decides the shell of a step: the job's runner, the
 * step's "shell:" and the step's "run:" body. Every workflow in this
 * repository is written in the same shape, two spaces per level, and a
 * parser that reads more of the file would have more ways to be wrong.
 */
function parseWorkflow(text) {
  const lines = text.split(/\r?\n/)
  const jobs = []
  let inJobs = false
  let job = null
  let step = null
  let block = null

  const finishBlock = () => {
    if (!block) return
    if (block.owner === "step" && step) step[block.key] = block.lines.join("\n")
    block = null
  }

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]
    if (block) {
      if (raw.trim() === "" || indentOf(raw) > block.indent) {
        block.lines.push(raw)
        continue
      }
      finishBlock()
    }
    if (raw.trim() === "" || raw.trimStart().startsWith("#")) continue

    const indent = indentOf(raw)
    const text = raw.trim()

    if (indent === 0) {
      inJobs = /^jobs:\s*$/.test(text)
      continue
    }
    if (!inJobs) continue

    if (indent === 2 && /^[\w.-]+:\s*$/.test(text)) {
      job = { id: text.replace(/:\s*$/, ""), runsOn: null, steps: [] }
      jobs.push(job)
      step = null
      continue
    }
    if (!job) continue

    if (indent === 4) {
      const match = /^runs-on:\s*(.*)$/.exec(text)
      if (match) job.runsOn = stripQuotes(match[1])
      continue
    }

    if (indent === 6 && /^-\s+/.test(text)) {
      step = { name: null, shell: null, run: null, line: index + 1 }
      job.steps.push(step)
      const rest = text.replace(/^-\s+/, "")
      const match = /^([\w.-]+):\s*(.*)$/.exec(rest)
      if (match) {
        if (match[1] === "name") step.name = stripQuotes(match[2])
        else if (match[1] === "shell") step.shell = stripQuotes(match[2])
        else if (match[1] === "run") {
          if (isBlockScalar(match[2])) block = { owner: "step", key: "run", indent: indent + 2, lines: [] }
          else step.run = match[2]
        }
      }
      continue
    }

    if (step && indent === 8) {
      const match = /^([\w.-]+):\s*(.*)$/.exec(text)
      if (!match) continue
      if (match[1] === "name") step.name = stripQuotes(match[2])
      else if (match[1] === "shell") step.shell = stripQuotes(match[2])
      else if (match[1] === "run") {
        if (isBlockScalar(match[2])) block = { owner: "step", key: "run", indent, lines: [] }
        else step.run = match[2]
      }
      continue
    }
  }
  finishBlock()
  return jobs
}

/**
 * The shell a step runs under. The runner decides it when the step does not
 * say: bash on Linux and macOS, PowerShell on Windows.
 */
function effectiveShell(step, job) {
  if (step.shell) return step.shell
  const runner = (job.runsOn ?? "").toLowerCase()
  if (runner.includes("windows")) return "pwsh"
  return "bash"
}

function bashOnlyIn(body) {
  if (!body) return []
  return BASH_ONLY.filter((syntax) => syntax.re.test(body)).map((syntax) => syntax.label)
}

function workflowFiles(paths) {
  const targets = paths.length > 0 ? paths : [join(ROOT, ".github", "workflows")]
  const files = []
  for (const target of targets) {
    const absolute = resolve(target)
    let stat
    try {
      stat = statSync(absolute)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absolute)) {
        if (entry.endsWith(".yml") || entry.endsWith(".yaml")) files.push(join(absolute, entry))
      }
    } else {
      files.push(absolute)
    }
  }
  return files.sort()
}

function findStep(jobs, name) {
  // A name can appear in more than one job. The Windows one is the one that
  // matters here: that is the job whose runner cannot run bash.
  let first = null
  for (const job of jobs) {
    for (const step of job.steps) {
      if (step.name !== name) continue
      const onWindows = (job.runsOn ?? "").toLowerCase().includes("windows")
      if (onWindows) return { job, step }
      if (!first) first = { job, step }
    }
  }
  return first
}

const problems = []
const files = workflowFiles(process.argv.slice(2))
if (files.length === 0) {
  console.error("no workflow files to check")
  process.exit(1)
}

const parsed = new Map()
for (const file of files) {
  const jobs = parseWorkflow(readFileSync(file, "utf8"))
  parsed.set(file, jobs)
  for (const job of jobs) {
    for (const step of job.steps) {
      if (!step.run) continue
      const syntax = bashOnlyIn(step.run)
      if (syntax.length === 0) continue
      const shell = effectiveShell(step, job)
      if (shell === "bash") continue
      problems.push(
        `${file}:${step.line}: the step ${step.name ? `"${step.name}"` : "without a name"} runs ${syntax.join(", ")} ` +
          `under "${shell}", which cannot run it. Give the step "shell: bash", or write it in ${shell}.`,
      )
    }
  }
}

// The release step and the copy that proves it have to be the same step.
const releaseFile = files.find((file) => file.endsWith("release.yml"))
const ciFile = files.find((file) => file.endsWith("ci.yml"))
if (releaseFile && ciFile) {
  const release = findStep(parsed.get(releaseFile), RELEASE_VERSION_STEP)
  const proof = findStep(parsed.get(ciFile), PROOF_VERSION_STEP)

  if (!release) {
    problems.push(`${releaseFile}: the step "${RELEASE_VERSION_STEP}" is gone, and the release needs it to write VERSION and WA_VERSION.`)
  }
  if (!proof) {
    problems.push(
      `${ciFile}: no step proves the release version step on a Windows runner. Add the step "${PROOF_VERSION_STEP}" ` +
        `to the windows job, with the same body as "${RELEASE_VERSION_STEP}".`,
    )
  } else {
    if (!proof.job.runsOn || !proof.job.runsOn.toLowerCase().includes("windows")) {
      problems.push(
        `${ciFile}:${proof.step.line}: the step "${PROOF_VERSION_STEP}" runs on "${proof.job.runsOn}", not on Windows, ` +
          `so it proves nothing about the runner the release uses.`,
      )
    }
    if (release && !proof.step.run.includes(release.step.run)) {
      problems.push(
        `${ciFile}:${proof.step.line}: the step "${PROOF_VERSION_STEP}" does not run the body of "${RELEASE_VERSION_STEP}". ` +
          `The release body is what the tag runs, so the proof has to contain it.`,
      )
    } else if (release && proof.step.run.length <= release.step.run.length) {
      problems.push(
        `${ciFile}:${proof.step.line}: the step "${PROOF_VERSION_STEP}" runs the body of "${RELEASE_VERSION_STEP}" and nothing else. ` +
          `It has to check what the body wrote, or it proves nothing.`,
      )
    }
  }
}

if (problems.length > 0) {
  console.error("the workflow shell gate failed:")
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`the workflow shell gate passed (${files.length} workflow files)`)
