// Printing the registry.
//
// This is the text a `wa flows` command would print. It lives here, in the
// flows package, so the CLI stays untouched: the command can be wired in
// later by importing renderFlows and nothing else changes.
//
// The output has two shapes: a table for a terminal and the same data as
// JSON, so a script can read it.

import { registry } from "./registry.ts"
import type { FlowDefinition, FlowStatus } from "./types.ts"

/** One row of the flow table. */
export interface FlowRow {
  readonly id: string
  readonly entity: string
  readonly title: string
  readonly status: FlowStatus
  readonly reason: string
  readonly states: number
  readonly actions: number
  readonly implementedBy: readonly string[]
  readonly gaps: readonly string[]
}

function row(flow: FlowDefinition): FlowRow {
  return {
    id: flow.id,
    entity: flow.entity,
    title: flow.title,
    status: flow.status,
    reason: flow.reason,
    states: flow.states.length,
    actions: flow.actions.length,
    implementedBy: flow.implementedBy.map((e) => e.module),
    gaps: flow.gaps,
  }
}

/** Every flow as a row. */
export function flowRows(): FlowRow[] {
  return registry.flows.map(row)
}

/** The rows of one area, for example "daily". */
export function flowRowsOfArea(area: string): FlowRow[] {
  return flowRows().filter((r) => r.id.startsWith(`${area}.`))
}

/** The rows with a given status. */
export function flowRowsWithStatus(status: FlowStatus): FlowRow[] {
  return flowRows().filter((r) => r.status === status)
}

/** The registry as plain JSON, for a script. */
export function flowJson(): string {
  return JSON.stringify(
    {
      version: registry.version,
      entities: registry.entities.map((e) => ({
        id: e.id,
        title: e.title,
        kinds: e.kinds.map((k) => ({
          id: k.id,
          status: k.status,
          reason: k.reason,
        })),
      })),
      flows: flowRows(),
    },
    null,
    2,
  )
}

/** The flow table as plain text lines. */
export function renderFlows(): string {
  const lines: string[] = []
  lines.push(`wa user flows (registry ${registry.version})`)
  lines.push("")
  for (const area of ["onboard", "account", "daily", "agent", "runtime"]) {
    const rows = flowRowsOfArea(area)
    if (rows.length === 0) continue
    lines.push(`${area}:`)
    for (const r of rows) {
      const gap = r.gaps.length > 0 ? ` (${r.gaps.length} gap${r.gaps.length === 1 ? "" : "s"})` : ""
      lines.push(`  ${r.status.padEnd(16)} ${r.reason.padEnd(14)} ${r.id}${gap}`)
      lines.push(`  ${" ".repeat(16)} ${r.title}`)
    }
    lines.push("")
  }
  const counts = { implemented: 0, partial: 0, "not-implemented": 0 }
  for (const r of flowRows()) counts[r.status] += 1
  lines.push(
    `${counts.implemented} implemented, ${counts.partial} partial, ${counts["not-implemented"]} not implemented`,
  )
  return lines.join("\n")
}
