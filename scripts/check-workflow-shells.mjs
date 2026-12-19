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
// The runner decides the shell, so the gate has to read the runner. A
// "runs-on" that is a list, "runs-on: [self-hosted, windows]", names the
// runner as well as a plain string does. A "runs-on" that is an expression,
// "runs-on: ${{ matrix.os }}", is read through the job's matrix: if any
// value of the matrix's "os" entry mentions windows, the job runs on
// Windows at least once, and a step whose body is bash dies there. A job
// whose runner cannot be read is a failure, not a skip: a gate that stays
// quiet about a runner it cannot resolve is the failure mode this gate
// exists to remove.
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

/** True for a value that is a GitHub expression, "runs-on: ${{ matrix.os }}". */
function isExpression(value) {
  return /\$\{\{.*\}\}/.test(value)
}

/**
 * Reads an inline list, "runs-on: [self-hosted, windows]".
 * Returns null when the value is not a list.
 */
function parseInlineList(value) {
  const trimmed = value.trim()
  if (!trimmed.startsWith("[")) return null
  const end = trimmed.lastIndexOf("]")
  if (end < 0) return null
  const inner = trimmed.slice(1, end)
  const items = inner
    .split(",")
    .map((part) => stripQuotes(part.trim()))
    .filter((part) => part.length > 0)
  return items.length > 0 ? items : null
}

/** Reads a block list, the "- item" lines under a key. */
function parseBlockList(lines) {
  const items = []
  for (const line of lines) {
    const match = /^\s*-\s*(.*)$/.exec(line)
    if (match) items.push(stripQuotes(match[1]))
  }
  return items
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
  let inStrategy = false
  let inMatrix = false
  let job = null
  let step = null
  let block = null

  const finishBlock = () => {
    if (!block) return
    if (block.owner === "step" && step) step[block.key] = block.lines.join("\n")
    else if (block.owner === "job" && job) job[block.key] = parseBlockList(block.lines)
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
      job = {
        id: text.replace(/:\s*$/, ""),
        runsOn: null,
        runsOnItems: null,
        matrixOs: null,
        steps: [],
      }
      jobs.push(job)
      step = null
      inStrategy = false
      inMatrix = false
      continue
    }
    if (!job) continue

    if (indent === 4) {
      inStrategy = false
      inMatrix = false
      const match = /^runs-on:\s*(.*)$/.exec(text)
      if (match) {
        const value = match[1].trim()
        job.runsOn = value
        const list = parseInlineList(value)
        if (list) job.runsOnItems = list
        else if (value === "") block = { owner: "job", key: "runsOnItems", indent: indent + 1, lines: [] }
      } else if (/^strategy:\s*$/.test(text)) {
        inStrategy = true
      }
      continue
    }

    if (inStrategy) {
      if (indent === 6 && /^matrix:\s*$/.test(text)) {
        inMatrix = true
        continue
      }
      if (inMatrix && indent === 8) {
        const match = /^os:\s*(.*)$/.exec(text)
        if (match) {
          const value = match[1].trim()
          const list = parseInlineList(value)
          if (list) job.matrixOs = list
          else if (value === "") block = { owner: "job", key: "matrixOs", indent: indent + 1, lines: [] }
          else job.matrixOs = [stripQuotes(value)]
        }
        continue
      }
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
 * The runner a job runs on: "windows", "unix", or "unknown".
 *
 * A list, "runs-on: [self-hosted, windows]", names the runner as well as a
 * plain string does. An expression, "runs-on: ${{ matrix.os }}", is read
 * through the job's matrix: the job runs on Windows as soon as any value of
 * the matrix's "os" entry mentions windows, because a step whose body is
 * bash dies on the Windows leg of that matrix.
 *
 * "unknown" is a real answer, not a silent skip. The caller fails on it.
 */
function runnerKind(job) {
  const runsOn = (job.runsOn ?? "").trim()
  if (runsOn === "") return "unknown"

  if (job.runsOnItems && job.runsOnItems.length > 0) {
    const items = job.runsOnItems
    if (items.some((item) => item.toLowerCase().includes("windows"))) return "windows"
    if (items.some((item) => isExpression(item))) return "unknown"
    return "unix"
  }

  if (isExpression(runsOn)) {
    const os = job.matrixOs ?? []
    if (os.length === 0) return "unknown"
    if (os.some((item) => item.toLowerCase().includes("windows"))) return "windows"
    if (os.some((item) => isExpression(item))) return "unknown"
    return "unix"
  }

  if (runsOn.toLowerCase().includes("windows")) return "windows"
  return "unix"
}

/**
 * The shell a step runs under. The runner decides it when the step does not
 * say: bash on Linux and macOS, PowerShell on Windows.
 */
function effectiveShell(step, kind) {
  if (step.shell) return step.shell
  if (kind === "windows") return "pwsh"
  if (kind === "unix") return "bash"
  return "unknown"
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
      if (runnerKind(job) === "windows") return { job, step }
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
    const kind = runnerKind(job)
    if (kind === "unknown") {
      // The gate looked at this job and could not tell what shell it runs
      // under. That is a failure, not a skip: a job the gate cannot read is
      // exactly where the release could break again.
      problems.push(
        `${file}: the job "${job.id}" runs on "${job.runsOn ?? ""}", which the gate cannot resolve to a runner, ` +
          `so it cannot tell what shell the steps run under. Name the runner, or name an "os" entry in the job's matrix.`,
      )
    }
    for (const step of job.steps) {
      if (!step.run) continue
      const syntax = bashOnlyIn(step.run)
      if (syntax.length === 0) continue
      const shell = effectiveShell(step, kind)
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
    if (runnerKind(proof.job) !== "windows") {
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
