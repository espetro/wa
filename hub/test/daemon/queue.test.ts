// The interaction mode and the outbox.
//
// The mode is configuration, not a code path: the same daemon sends for an
// `rw` surface and queues for an `r` one. The queue is shared state: the
// CLI queues into it and the TUI reads it, so a read-only surface never
// loses work.

import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SendGuard } from "../../src/daemon/sendguard.ts"
import { Client, FAMILY, expectCode, setup, teardown, type Rig } from "./helpers.ts"

const RW = { device: "rw", tui: "rw", cli: "rw", mcp: "rw" } as const
const R = { device: "r", tui: "r", cli: "r", mcp: "r" } as const

function guard(): SendGuard {
  return new SendGuard({ policy: { minIntervalS: 0, jitterS: 0 }, sleep: async () => {} })
}

async function client(rig: Rig, surface: "tui" | "cli" | "mcp" = "cli"): Promise<Client> {
  const c = await Client.connect(rig.addrFile)
  c.surface = surface
  return c
}

test("the default mode is r: a send is queued, not sent", async () => {
  const rig = await setup({ sendGuard: guard() })
  try {
    const c = await client(rig)
    const res = (await c.request("send", { chat: FAMILY.id, text: "queued body" }, rig.humanToken)) as {
      ok: boolean
      queued: boolean
      id: string
    }
    assert.equal(res.ok, true)
    assert.equal(res.queued, true)
    assert.ok(res.id)
    assert.equal(rig.net.sent.length, 0, "nothing reached the wire")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("an rw surface sends straight away", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { ...RW } })
  try {
    const c = await client(rig)
    const res = (await c.request("send", { chat: FAMILY.id, text: "sent body" }, rig.humanToken)) as {
      ok: boolean
      queued: boolean
    }
    assert.equal(res.ok, true)
    assert.equal(res.queued, false)
    assert.equal(rig.net.sent.length, 1)
    assert.equal(rig.net.sent[0].text, "sent body")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("the device mode narrows the surface: rw device, r surface queues", async () => {
  const rig = await setup({
    sendGuard: guard(),
    modes: { device: "rw", tui: "rw", cli: "r", mcp: "r" },
  })
  try {
    const cli = await client(rig, "cli")
    const cliRes = (await cli.request("send", { chat: FAMILY.id, text: "from cli" }, rig.humanToken)) as {
      queued: boolean
    }
    assert.equal(cliRes.queued, true)
    cli.close()

    const tui = await client(rig, "tui")
    const tuiRes = (await tui.request("send", { chat: FAMILY.id, text: "from tui" }, rig.humanToken)) as {
      queued: boolean
    }
    assert.equal(tuiRes.queued, false)
    assert.equal(rig.net.sent.length, 1)
    assert.equal(rig.net.sent[0].text, "from tui")
    tui.close()
  } finally {
    await teardown(rig)
  }
})

test("an r device queues even for an rw surface", async () => {
  const rig = await setup({
    sendGuard: guard(),
    modes: { device: "r", tui: "rw", cli: "rw", mcp: "rw" },
  })
  try {
    const c = await client(rig, "tui")
    const res = (await c.request("send", { chat: FAMILY.id, text: "nope" }, rig.humanToken)) as {
      queued: boolean
    }
    assert.equal(res.queued, true)
    assert.equal(rig.net.sent.length, 0)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("queue.list shows what a read-only surface queued", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { ...R } })
  try {
    const c = await client(rig)
    await c.request("send", { chat: FAMILY.id, text: "first" }, rig.humanToken)
    await c.request("send", { chat: FAMILY.id, text: "second" }, rig.humanToken)
    const items = (await c.request("queue.list", {}, rig.humanToken)) as {
      id: string
      text: string
      state: string
    }[]
    assert.equal(items.length, 2)
    assert.equal(items[0].text, "first")
    assert.equal(items[0].state, "queued")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("a queued message survives a restart", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { ...R } })
  const dir = rig.dir
  try {
    const c = await client(rig)
    await c.request("send", { chat: FAMILY.id, text: "durable" }, rig.humanToken)
    c.close()
    const file = join(rig.stateDir, "queue.json")
    const raw = JSON.parse(readFileSync(file, "utf8")) as { items: { text: string }[] }
    assert.equal(raw.items.length, 1)
    assert.equal(raw.items[0].text, "durable")
  } finally {
    await teardown(rig)
  }
  assert.ok(dir)
})

test("queue.send sends a queued message from an rw surface", async () => {
  const rig = await setup({
    sendGuard: guard(),
    modes: { device: "rw", tui: "rw", cli: "r", mcp: "r" },
  })
  try {
    const cli = await client(rig, "cli")
    await cli.request("send", { chat: FAMILY.id, text: "from the outbox" }, rig.humanToken)
    const items = (await cli.request("queue.list", {}, rig.humanToken)) as { id: string }[]
    assert.equal(items.length, 1)
    cli.close()

    // The CLI is read-only: it may not send the queued message.
    const cli2 = await client(rig, "cli")
    await expectCode(cli2.request("queue.send", { id: items[0].id }, rig.humanToken), "denied")
    cli2.close()

    // The TUI may.
    const tui = await client(rig, "tui")
    const sent = (await tui.request("queue.send", { id: items[0].id }, rig.humanToken)) as {
      state: string
    }
    assert.equal(sent.state, "sent")
    assert.equal(rig.net.sent.length, 1)
    assert.equal(rig.net.sent[0].text, "from the outbox")
    tui.close()
  } finally {
    await teardown(rig)
  }
})

test("queue.cancel removes a queued message", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { ...R } })
  try {
    const c = await client(rig)
    await c.request("send", { chat: FAMILY.id, text: "drop me" }, rig.humanToken)
    const items = (await c.request("queue.list", {}, rig.humanToken)) as { id: string }[]
    assert.equal(items.length, 1)
    const cancelled = (await c.request("queue.cancel", { id: items[0].id }, rig.humanToken)) as {
      state: string
    }
    assert.equal(cancelled.state, "cancelled")
    const after = (await c.request("queue.list", {}, rig.humanToken)) as unknown[]
    assert.equal(after.length, 0)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("an unknown queue id is not found", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { ...R } })
  try {
    const c = await client(rig)
    await expectCode(c.request("queue.cancel", { id: "q999" }, rig.humanToken), "not_found")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("queue.mode tells the client which mode it resolved", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { device: "rw", tui: "rw", cli: "r", mcp: "r" } })
  try {
    const cli = await client(rig, "cli")
    const mode = (await cli.request("queue.mode", {}, rig.humanToken)) as { surface: string; mode: string }
    assert.equal(mode.surface, "cli")
    assert.equal(mode.mode, "r")
    cli.close()

    const tui = await client(rig, "tui")
    const tuiMode = (await tui.request("queue.mode", {}, rig.humanToken)) as { surface: string; mode: string }
    assert.equal(tuiMode.surface, "tui")
    assert.equal(tuiMode.mode, "rw")
    tui.close()
  } finally {
    await teardown(rig)
  }
})

test("an agent account may never send, whatever the surface says", async () => {
  const rig = await setup({ sendGuard: guard(), modes: { ...RW } })
  try {
    const human = await Client.connect(rig.addrFile)
    const created = (await human.request("token.create", { profile: "drafter" }, rig.humanToken)) as {
      token: string
    }
    human.close()

    const agent = await Client.connect(rig.addrFile)
    agent.surface = "tui"
    // The agent account is not the human, so it cannot send: the daemon
    // refuses the send before the mode is even consulted.
    await expectCode(agent.request("send", { chat: FAMILY.id, text: "nope" }, created.token), "denied")
    assert.equal(rig.net.sent.length, 0)
    agent.close()
  } finally {
    await teardown(rig)
  }
})
