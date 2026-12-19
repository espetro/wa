// Generates the flow sections of docs/USER-FLOWS.md from the registry.
//
// The prose around it is written by hand; the tables of states, actions,
// transitions and evidence are generated, so the document and the registry
// cannot drift apart. Run it with:
//
//   node --experimental-strip-types hub/scripts/flows-doc.ts
//
// It prints the generated part to stdout. The doc-sync test checks the
// result against the registry.

import { registry } from "../src/flows/registry.ts"
import type { FlowDefinition, EntityDefinition } from "../src/flows/types.ts"

const areas: { id: string; title: string; blurb: string }[] = [
  {
    id: "onboard",
    title: "Onboarding",
    blurb:
      "Everything between having no account and having a linked device: pairing, refusing to pair twice, bringing a legacy session over, and the read-only window that follows a new link.",
  },
  {
    id: "account",
    title: "Account management",
    blurb:
      "The account is the identity the user acts as: a capability profile and the tokens that carry it. The account commands and the token commands write the profiles file the hub reads, and the MCP server and the TUI show the same accounts.",
  },
  {
    id: "daily",
    title: "Daily use",
    blurb:
      "The flows a user runs every day: look at the chats, read, search, send, review the drafts an agent left, watch the events, and work in the terminal UI.",
  },
  {
    id: "agent",
    title: "Agent use",
    blurb:
      "The surface an agent gets. The rule that shapes all of it: an agent reads and drafts, and a human sends.",
  },
  {
    id: "runtime",
    title: "Runtime lifecycle",
    blurb:
      "The processes behind the product: the hub daemon and the Go sidecar that owns the WhatsApp connection, and what happens when one of them is not there.",
  },
]

function statusWord(status: string): string {
  if (status === "implemented") return "implemented"
  if (status === "partial") return "partial"
  return "not implemented"
}

function kindTable(entity: EntityDefinition): string {
  if (entity.kinds.length === 0) return ""
  const out: string[] = []
  out.push(`## ${entity.title} kinds`)
  out.push("")
  out.push("| Kind | Status | Reason | How wa handles it |")
  out.push("|---|---|---|---|")
  for (const kind of entity.kinds) {
    const how = kind.how.replace(/\|/g, "\\|")
    out.push(`| \`${kind.id}\` | ${statusWord(kind.status)} | \`${kind.reason}\` | ${how} |`)
  }
  out.push("")
  return out.join("\n")
}

function flowSection(flow: FlowDefinition): string {
  const out: string[] = []
  out.push(`### \`${flow.id}\` ${flow.title}`)
  out.push("")
  out.push(flow.summary)
  out.push("")
  out.push(`- Status: **${statusWord(flow.status)}**`)
  out.push(`- Reason: \`${flow.reason}\``)
  out.push(`- Entity: ${flow.entity}`)
  out.push("")
  out.push("States and actions:")
  out.push("")
  out.push("| State | What it means |")
  out.push("|---|---|")
  for (const s of flow.states) out.push(`| \`${s.id}\` | ${s.description} |`)
  out.push("")
  out.push("| Action | What it means |")
  out.push("|---|---|")
  for (const a of flow.actions) out.push(`| \`${a.id}\` | ${a.description} |`)
  out.push("")
  out.push("| From | Action | To | Guard |")
  out.push("|---|---|---|---|")
  for (const t of flow.transitions) {
    out.push(`| \`${t.from}\` | \`${t.action}\` | \`${t.to}\` | ${t.guard ? `\`${t.guard}\`` : ""} |`)
  }
  out.push("")
  if (flow.implementedBy.length > 0) {
    out.push("Implemented by:")
    out.push("")
    for (const e of flow.implementedBy) {
      const exports = e.exports && e.exports.length > 0 ? ` (${e.exports.map((x) => `\`${x}\``).join(", ")})` : ""
      const note = e.note ? `: ${e.note}` : ""
      out.push(`- \`${e.module}\`${exports}${note}`)
    }
    out.push("")
  }
  if (flow.gaps.length > 0) {
    out.push("What is missing:")
    out.push("")
    for (const g of flow.gaps) out.push(`- ${g}`)
    out.push("")
  }
  return out.join("\n")
}

const out: string[] = []

out.push("## Flow index")
out.push("")
out.push("| Flow | Title | Status | Reason |")
out.push("|---|---|---|---|")
for (const area of areas) {
  for (const flow of registry.flows.filter((f) => f.id.startsWith(`${area.id}.`))) {
    out.push(`| \`${flow.id}\` | ${flow.title} | ${statusWord(flow.status)} | \`${flow.reason}\` |`)
  }
}
out.push("")

// Kind index
out.push("## Kind index")
out.push("")
out.push("| Kind | Status |")
out.push("|---|---|")
for (const entity of registry.entities) {
  for (const kind of entity.kinds) {
    out.push(`| \`${kind.id}\` | ${statusWord(kind.status)} |`)
  }
}
out.push("")

// Per-entity kind tables with reasons
for (const entity of registry.entities) {
  const table = kindTable(entity)
  if (table) out.push(table)
}

for (const area of areas) {
  out.push(`## ${area.title}`)
  out.push("")
  out.push(area.blurb)
  out.push("")
  for (const flow of registry.flows.filter((f) => f.id.startsWith(`${area.id}.`))) {
    out.push(flowSection(flow))
  }
}

process.stdout.write(out.join("\n"))
