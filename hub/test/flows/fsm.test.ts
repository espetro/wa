// The machine in hub/src/flows/fsm.ts.
//
// A flow is a table of transitions and a reducer. These tests check the
// reducer: a guarded edge is only taken when the guard holds, an action with
// no edge is refused, and the states a machine claims are the ones it can
// reach.

import { test } from "node:test"
import assert from "node:assert/strict"
import { registry, flowById } from "../../src/flows/registry.ts"
import {
  actionsFrom,
  hasState,
  initialState,
  machineOf,
  nextState,
  reachableStates,
  run,
  unreachableStates,
} from "../../src/flows/fsm.ts"

test("the machine of a flow starts in its initial state", () => {
  const flow = flowById("onboard.pair-code")
  assert.ok(flow)
  const m = machineOf(flow)
  assert.equal(initialState(m), flow.initial)
  assert.ok(hasState(m, flow.initial))
})

test("an action with an edge moves the machine", () => {
  const flow = flowById("onboard.pair-code")
  assert.ok(flow)
  const m = machineOf(flow)
  const to = nextState(m, "unpaired", "pair")
  assert.equal(to, "spawning")
})

test("an action with no edge is refused", () => {
  const flow = flowById("onboard.pair-code")
  assert.ok(flow)
  const m = machineOf(flow)
  assert.equal(nextState(m, "unpaired", "code"), null)
})

test("a guarded edge is not taken without a resolver", () => {
  const flow = flowById("daily.send")
  assert.ok(flow)
  const m = machineOf(flow)
  const guarded = flow.transitions.find((t) => t.guard === "human-client")
  assert.ok(guarded, "daily.send has no guarded edge")
  assert.equal(nextState(m, guarded.from, guarded.action), null)
  assert.equal(
    nextState(m, guarded.from, guarded.action, () => true),
    guarded.to,
  )
  assert.equal(
    nextState(m, guarded.from, guarded.action, () => false),
    null,
  )
})

test("actionsFrom lists what a state accepts", () => {
  const flow = flowById("daily.send")
  assert.ok(flow)
  const m = machineOf(flow)
  // Without a resolver the guarded edges stay closed, so no action is listed.
  assert.deepEqual(actionsFrom(m, "linked"), [])
  assert.deepEqual(actionsFrom(m, "linked", () => true), ["send"])
})

test("run walks the actions and stops at a refused one", () => {
  const flow = flowById("onboard.pair-code")
  assert.ok(flow)
  const m = machineOf(flow)
  const ok = run(m, ["pair", "code", "success", "history-start", "history-done"])
  assert.equal(ok.state, "linked")
  assert.equal(ok.refused, undefined)
  assert.equal(ok.steps.length, 5)

  const stopped = run(m, ["pair", "code", "history-done"])
  assert.equal(stopped.refused, "history-done")
  assert.equal(stopped.state, "code-shown")
})

test("every flow in the registry is a machine with no unreachable state", () => {
  for (const flow of registry.flows) {
    const m = machineOf(flow)
    assert.deepEqual(unreachableStates(m), [], `flow ${flow.id} has unreachable states`)
    assert.ok(reachableStates(m).length > 0)
  }
})
