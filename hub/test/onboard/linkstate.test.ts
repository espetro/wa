// The link state is one decision, shared by every surface.
//
// The doctor, the health hint that `wa status` prints, the `action` of the
// status reply and the refusal inside the pair flow all have to agree on
// two things: what the link state is, and which command repairs it. These
// tests pin that agreement for the four states, so a surface that drifts
// away from the shared decision fails here.

import assert from "node:assert/strict"
import { test } from "node:test"
import {
  PAIR_COMMAND,
  PAIR_FORCE_COMMAND,
  isLinkStateKind,
  linkHint,
  linkState,
  linkStateOfKind,
  noLinkedSession,
  repairSentence,
} from "../../src/linkstate.ts"
import { deviceCheck } from "../../src/onboard/doctor.ts"
import { shapeStatus } from "../../src/status.ts"
import { healthFromStatus, hintFor } from "../../src/health.ts"

/** The four states, from the evidence each one rests on. */
const LINKED = linkState({ paired: true, loggedOut: false, record: false })
const WAS_LINKED = linkState({ paired: false, loggedOut: false, record: true })
const NEVER_LINKED = linkState({ paired: false, loggedOut: false, record: false })
const UNKNOWN = linkState({ paired: null, loggedOut: false, record: false })

test("the four states come out of the evidence", () => {
  assert.equal(LINKED.kind, "linked")
  assert.equal(WAS_LINKED.kind, "was_linked")
  assert.equal(NEVER_LINKED.kind, "never_linked")
  assert.equal(UNKNOWN.kind, "unknown")
  for (const state of [LINKED, WAS_LINKED, NEVER_LINKED, UNKNOWN]) {
    assert.ok(isLinkStateKind(state.kind))
  }
})

test("the repair command follows the state, and it is one function", () => {
  // A device that was linked once is never replaced without --force.
  assert.equal(WAS_LINKED.repair, PAIR_FORCE_COMMAND)
  // A device that was never linked pairs with plain `wa pair`.
  assert.equal(NEVER_LINKED.repair, PAIR_COMMAND)
  assert.equal(UNKNOWN.repair, PAIR_COMMAND)
  // The same rule, read off a state another surface already decided.
  assert.equal(linkStateOfKind("was_linked").repair, PAIR_FORCE_COMMAND)
  assert.equal(linkStateOfKind("never_linked").repair, PAIR_COMMAND)
  assert.equal(linkStateOfKind("linked").repair, PAIR_FORCE_COMMAND)
})

test("no linked session is the health state's logged_out, and nothing else", () => {
  assert.equal(noLinkedSession(NEVER_LINKED), true)
  assert.equal(noLinkedSession(WAS_LINKED), true)
  assert.equal(noLinkedSession(LINKED), false)
  assert.equal(noLinkedSession(UNKNOWN), false)
})

test("the wording follows the state: no logout and no unlink when there is no device", () => {
  const fresh = linkHint(NEVER_LINKED)
  assert.ok(!fresh.includes("logged this device out"), fresh)
  assert.ok(!fresh.includes("unlink the device on your phone"), fresh)
  assert.ok(fresh.includes(PAIR_COMMAND), fresh)

  const gone = linkHint(WAS_LINKED)
  assert.ok(gone.includes("unlink the device on your phone"), gone)
  assert.ok(gone.includes(PAIR_FORCE_COMMAND), gone)

  const linked = linkHint(LINKED)
  assert.ok(!linked.includes("wa pair"), linked)
})

test("the repair sentence names the command that works", () => {
  assert.equal(repairSentence(NEVER_LINKED), `run \`${PAIR_COMMAND}\``)
  assert.equal(repairSentence(WAS_LINKED), `unlink the device on your phone, then run \`${PAIR_FORCE_COMMAND}\` again`)
  assert.equal(repairSentence(LINKED), "")
})

test("the doctor names the same command for every state", () => {
  const fresh = deviceCheck({ link: NEVER_LINKED, hubReachable: true, connected: false })
  assert.equal(fresh.status, "warn")
  assert.ok(fresh.detail.includes(PAIR_COMMAND), fresh.detail)
  assert.ok(!fresh.detail.includes(PAIR_FORCE_COMMAND), fresh.detail)
  assert.ok(!fresh.detail.includes("logged this device out"), fresh.detail)

  const gone = deviceCheck({ link: WAS_LINKED, hubReachable: true, connected: false })
  assert.equal(gone.status, "fail")
  assert.ok(gone.detail.includes(PAIR_FORCE_COMMAND), gone.detail)

  const linked = deviceCheck({ link: LINKED, hubReachable: true, connected: true })
  assert.equal(linked.status, "pass")

  const unknown = deviceCheck({ link: UNKNOWN, hubReachable: false, connected: null })
  assert.equal(unknown.status, "warn")
})

test("the status reply and the health hint name the same command", () => {
  // never linked: plain `wa pair` everywhere.
  const freshStatus = shapeStatus({ connected: false, sidecar: "up", paired: false, link_state: "never_linked" })
  assert.equal(freshStatus.action, `run \`${PAIR_COMMAND}\``)

  const freshHealth = healthFromStatus(false, 0)
  freshHealth.state = "logged_out"
  assert.equal(hintFor(freshHealth, {}, NEVER_LINKED), linkHint(NEVER_LINKED))

  // linked once, link gone: `wa pair --force` everywhere.
  const goneStatus = shapeStatus({ connected: false, sidecar: "up", paired: false, link_state: "was_linked" })
  assert.equal(goneStatus.action, `unlink the device on your phone, then run \`${PAIR_FORCE_COMMAND}\` again`)

  const goneHealth = healthFromStatus(false, 0)
  goneHealth.state = "logged_out"
  assert.equal(hintFor(goneHealth, {}, WAS_LINKED), linkHint(WAS_LINKED))
})
