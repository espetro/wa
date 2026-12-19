// The document and the registry must say the same thing.
//
// docs/USER-FLOWS.md is written by hand around the edges, but the flow tables
// in it are generated from hub/src/flows/registry.ts by
// hub/scripts/flows-doc.ts. This test checks the two against each other:
// every flow in the registry is documented, every flow documented exists in
// the registry, and the status and reason the document states are the ones
// the registry holds.
//
// The test also regenerates the generated part of the document and compares
// it with what is on disk, so a registry change that was not written back
// into the document fails here.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { registry } from "../../src/flows/registry.ts"
import type { FlowStatus } from "../../src/flows/types.ts"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..", "..", "..")
const docPath = join(repoRoot, "docs", "USER-FLOWS.md")
const doc = readFileSync(docPath, "utf8")

/** The flow ids the document mentions, in the order it mentions them. */
function documentedFlowIds(): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const pattern = /^### `([a-z]+\.[a-z0-9-]+)`/gm
  let match = pattern.exec(doc)
  while (match !== null) {
    if (!seen.has(match[1])) {
      seen.add(match[1])
      ids.push(match[1])
    }
    match = pattern.exec(doc)
  }
  return ids
}

/** The status and reason the document states for a flow. */
function documentedStatus(flowId: string): { status?: string; reason?: string } {
  const heading = doc.indexOf(`### \`${flowId}\``)
  if (heading < 0) return {}
  const end = doc.indexOf("\n### ", heading + 1)
  const section = doc.slice(heading, end < 0 ? doc.length : end)
  const status = /- Status: \*\*(.+?)\*\*/.exec(section)
  const reason = /- Reason: `(.+?)`/.exec(section)
  return {
    status: status ? status[1] : undefined,
    reason: reason ? reason[1] : undefined,
  }
}

function statusWord(status: FlowStatus): string {
  if (status === "implemented") return "implemented"
  if (status === "partial") return "partial"
  return "not implemented"
}

test("the document mentions every flow the registry has", () => {
  const documented = new Set(documentedFlowIds())
  for (const flow of registry.flows) {
    assert.ok(
      documented.has(flow.id),
      `the document does not describe the flow ${flow.id}`,
    )
  }
})

test("the document describes no flow the registry does not have", () => {
  const known = new Set(registry.flows.map((f) => f.id))
  for (const id of documentedFlowIds()) {
    assert.ok(known.has(id), `the document describes the unknown flow ${id}`)
  }
})

test("the document and the registry agree on every status", () => {
  for (const flow of registry.flows) {
    const stated = documentedStatus(flow.id)
    assert.equal(
      stated.status,
      statusWord(flow.status),
      `the document and the registry disagree on the status of ${flow.id}`,
    )
    assert.equal(
      stated.reason,
      flow.reason,
      `the document and the registry disagree on the reason of ${flow.id}`,
    )
  }
})

test("the document's flow index lists every flow with the same status", () => {
  const indexStart = doc.indexOf("## Flow index")
  assert.ok(indexStart >= 0, "the document has no flow index")
  const indexEnd = doc.indexOf("\n## ", indexStart + 1)
  const index = doc.slice(indexStart, indexEnd < 0 ? doc.length : indexEnd)
  const rows = [...index.matchAll(/^\| `([a-z]+\.[a-z0-9-]+)` \| (.+?) \| (.+?) \| `(.+?)` \|$/gm)]
  assert.equal(
    rows.length,
    registry.flows.length,
    `the flow index lists ${rows.length} flows, the registry has ${registry.flows.length}`,
  )
  for (const row of rows) {
    const flow = registry.flows.find((f) => f.id === row[1])
    assert.ok(flow, `the flow index lists the unknown flow ${row[1]}`)
    assert.equal(row[3], statusWord(flow.status), `the index has the wrong status for ${row[1]}`)
    assert.equal(row[4], flow.reason, `the index has the wrong reason for ${row[1]}`)
  }
})

test("the document's global kind table agrees with the registry", () => {
  const kinds = registry.entities.flatMap((e) => e.kinds)
  const globalKindTableStart = doc.indexOf("## Kind index")
  const globalKindTableEnd = doc.indexOf("\n## ", globalKindTableStart + 1)
  const globalKindTable = doc.slice(globalKindTableStart, globalKindTableEnd < 0 ? doc.length : globalKindTableEnd)
  const rows = [...globalKindTable.matchAll(/^\| `([a-z0-9-]+)` \| (implemented|partial|not implemented) \|/gm)]
  assert.ok(rows.length > 0, "the document has no global kind table")
  assert.equal(
    rows.length,
    kinds.length,
    `the global kind table lists ${rows.length} kinds, the registry has ${kinds.length}`,
  )
  for (const row of rows) {
    const kind = kinds.find((k) => k.id === row[1])
    assert.ok(kind, `the global kind table lists the unknown kind ${row[1]}`)
    assert.equal(row[2], statusWord(kind.status), `the global kind table has the wrong status for ${row[1]}`)
  }
})

test("the generated part of the document is up to date", () => {
  const generated = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(repoRoot, "hub", "scripts", "flows-doc.ts")],
    { cwd: join(repoRoot, "hub"), encoding: "utf8" },
  )
  assert.equal(generated.status, 0, `the generator failed: ${generated.stderr}`)
  const marker = "## Flow index"
  const start = doc.indexOf(marker)
  assert.ok(start >= 0, "the document has no generated part")
  const onDisk = doc.slice(start).replace(/\s+$/, "")
  assert.equal(
    onDisk,
    generated.stdout.replace(/\s+$/, ""),
    "the generated part of docs/USER-FLOWS.md is stale; run node --experimental-strip-types hub/scripts/flows-doc.ts and append its output",
  )
})
