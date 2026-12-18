// The daemon's stop request.
//
// On Windows no signal reaches the daemon, so it has to be asked to stop
// over its own transport. The request is the human's alone.

import assert from "node:assert/strict"
import { test } from "node:test"
import { Client, expectCode, setup, teardown } from "./helpers.ts"

test("only the human may stop the daemon", async () => {
  const rig = await setup()
  try {
    const c = await Client.connect(rig.sockPath)
    await expectCode(c.request("daemon.stop"), "denied")
    await expectCode(c.request("daemon.stop", {}, "wrong-token"), "denied")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("the human's stop request is answered and reaches the owner", async () => {
  let asked = 0
  const rig = await setup({
    onStopRequest: () => {
      asked++
    },
  })
  try {
    const c = await Client.connect(rig.sockPath)
    const res = (await c.request("daemon.stop", {}, rig.humanToken)) as { stopping: boolean }
    assert.equal(res.stopping, true)
    c.close()
    // The owner is called after the answer went out, so the client has its
    // acknowledgement before the daemon goes away.
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(asked, 1)
  } finally {
    await teardown(rig)
  }
})
