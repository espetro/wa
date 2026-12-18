// The honest-status test.
//
// The registry claims, for every flow, whether wa implements it and which
// modules do the work. This test checks the claims against the repository:
//
//   - every module named in implementedBy exists on disk,
//   - every name that module is said to export is really exported by it,
//   - an implemented flow has evidence and no gaps,
//   - a partial flow has both evidence and gaps,
//   - a not-implemented flow has no evidence and does have gaps,
//   - the reason code matches the status,
//   - every transition names states and actions that the flow declares.
//
// The point is that a wrong claim fails here. Changing a flow's status to
// "implemented" without pointing at the code that implements it breaks the
// test, and so does pointing at a module or an export that does not exist.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { registry } from "../../src/flows/registry.ts"
import { machineOf, unreachableStates } from "../../src/flows/fsm.ts"
import type { Evidence, FlowDefinition } from "../../src/flows/types.ts"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..", "..", "..")

/** True when the file exports that name. */
function exportsName(source: string, name: string): boolean {
  const patterns = [
    new RegExp(`export\\s+(?:async\\s+)?function\\s*\\*?\\s*${name}\\b`),
    new RegExp(`export\\s+(?:const|let|var|class|type|interface|enum)\\s+${name}\\b`),
    new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`, "s"),
  ]
  return patterns.some((p) => p.test(source))
}

function evidencePath(evidence: Evidence): string {
  return join(repoRoot, evidence.module)
}

test("every module named by the registry exists", () => {
  for (const flow of registry.flows) {
    for (const evidence of flow.implementedBy) {
      const path = evidencePath(evidence)
      assert.ok(
        existsSync(path),
        `flow ${flow.id} claims ${evidence.module}, which does not exist`,
      )
    }
  }
  for (const entity of registry.entities) {
    for (const kind of entity.kinds) {
      for (const evidence of kind.implementedBy) {
        const path = evidencePath(evidence)
        assert.ok(
          existsSync(path),
          `kind ${entity.id}.${kind.id} claims ${evidence.module}, which does not exist`,
        )
      }
    }
  }
})

test("every export the registry claims is really exported", () => {
  for (const flow of registry.flows) {
    for (const evidence of flow.implementedBy) {
      const names = evidence.exports ?? []
      if (names.length === 0) continue
      const source = readFileSync(evidencePath(evidence), "utf8")
      for (const name of names) {
        assert.ok(
          exportsName(source, name),
          `flow ${flow.id} claims ${evidence.module} exports ${name}, which it does not`,
        )
      }
    }
  }
  for (const entity of registry.entities) {
    for (const kind of entity.kinds) {
      for (const evidence of kind.implementedBy) {
        const names = evidence.exports ?? []
        if (names.length === 0) continue
        const source = readFileSync(evidencePath(evidence), "utf8")
        for (const name of names) {
          assert.ok(
            exportsName(source, name),
            `kind ${entity.id}.${kind.id} claims ${evidence.module} exports ${name}, which it does not`,
          )
        }
      }
    }
  }
})

function checkStatusShape(flow: FlowDefinition): void {
  if (flow.status === "implemented") {
    assert.ok(
      flow.implementedBy.length > 0,
      `flow ${flow.id} is implemented but names no module that implements it`,
    )
    assert.deepEqual(
      flow.gaps,
      [],
      `flow ${flow.id} is implemented but still lists gaps`,
    )
    assert.equal(flow.reason, "shipped", `flow ${flow.id} is implemented but its reason is not shipped`)
  }
  if (flow.status === "partial") {
    assert.ok(
      flow.implementedBy.length > 0,
      `flow ${flow.id} is partial but names no module for the part that exists`,
    )
    assert.ok(
      flow.gaps.length > 0,
      `flow ${flow.id} is partial but does not say what is missing`,
    )
    assert.notEqual(flow.reason, "shipped", `flow ${flow.id} is partial but its reason is shipped`)
  }
  if (flow.status === "not-implemented") {
    assert.deepEqual(
      flow.implementedBy,
      [],
      `flow ${flow.id} is not implemented but claims modules that implement it`,
    )
    assert.ok(
      flow.gaps.length > 0,
      `flow ${flow.id} is not implemented and does not say why`,
    )
    assert.notEqual(flow.reason, "shipped", `flow ${flow.id} is not implemented but its reason is shipped`)
  }
}

test("every flow's status matches its evidence", () => {
  for (const flow of registry.flows) {
    checkStatusShape(flow)
  }
  for (const entity of registry.entities) {
    for (const kind of entity.kinds) {
      if (kind.status === "implemented") {
        assert.ok(
          kind.implementedBy.length > 0,
          `kind ${entity.id}.${kind.id} is implemented but names no module`,
        )
        assert.equal(kind.reason, "shipped")
      } else {
        assert.notEqual(kind.reason, "shipped", `kind ${entity.id}.${kind.id} is ${kind.status} but its reason is shipped`)
      }
    }
  }
})

test("every flow id is unique and names a known entity", () => {
  const seen = new Set<string>()
  for (const flow of registry.flows) {
    assert.ok(!seen.has(flow.id), `flow id ${flow.id} is used twice`)
    seen.add(flow.id)
    const entityIds = registry.entities.map((e) => e.id)
    assert.ok(
      entityIds.includes(flow.entity),
      `flow ${flow.id} names the unknown entity ${flow.entity}`,
    )
  }
})

test("every flow is a well formed state machine", () => {
  for (const flow of registry.flows) {
    const stateIds = flow.states.map((s) => s.id)
    const actionIds = flow.actions.map((a) => a.id)
    assert.ok(stateIds.includes(flow.initial), `flow ${flow.id} has no state ${flow.initial}`)
    for (const t of flow.transitions) {
      assert.ok(stateIds.includes(t.from), `flow ${flow.id} has a transition from unknown state ${t.from}`)
      assert.ok(stateIds.includes(t.to), `flow ${flow.id} has a transition to unknown state ${t.to}`)
      assert.ok(actionIds.includes(t.action), `flow ${flow.id} has a transition with unknown action ${t.action}`)
    }
    const used = new Set(flow.transitions.map((t) => t.action))
    for (const action of actionIds) {
      assert.ok(used.has(action), `flow ${flow.id} declares the action ${action} but never uses it`)
    }
    const unreachable = unreachableStates(machineOf(flow))
    assert.deepEqual(
      unreachable,
      [],
      `flow ${flow.id} has states it can never reach: ${unreachable.join(", ")}`,
    )
  }
})

test("every entity is a well formed state machine", () => {
  for (const entity of registry.entities) {
    const stateIds = entity.states.map((s) => s.id)
    const actionIds = entity.actions.map((a) => a.id)
    assert.ok(stateIds.includes(entity.initial), `entity ${entity.id} has no state ${entity.initial}`)
    for (const t of entity.transitions) {
      assert.ok(stateIds.includes(t.from), `entity ${entity.id} has a transition from unknown state ${t.from}`)
      assert.ok(stateIds.includes(t.to), `entity ${entity.id} has a transition to unknown state ${t.to}`)
      assert.ok(actionIds.includes(t.action), `entity ${entity.id} has a transition with unknown action ${t.action}`)
    }
    const used = new Set(entity.transitions.map((t) => t.action))
    for (const action of actionIds) {
      assert.ok(used.has(action), `entity ${entity.id} declares the action ${action} but never uses it`)
    }
  }
})

test("the registry covers every area the product has", () => {
  const ids = registry.flows.map((f) => f.id)
  const areas = new Set(ids.map((id) => id.split(".")[0]))
  for (const area of ["onboard", "account", "daily", "agent", "runtime"]) {
    assert.ok(areas.has(area), `no flow in the area ${area}`)
  }
  // Every flow has a title and a summary a person can read.
  for (const flow of registry.flows) {
    assert.ok(flow.title.length > 0, `flow ${flow.id} has no title`)
    assert.ok(flow.summary.length > 40, `flow ${flow.id} has no real summary`)
  }
})
