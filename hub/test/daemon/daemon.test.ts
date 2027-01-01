import assert from "node:assert/strict"
import { test } from "node:test"
import { sendPolicyFromEnv } from "../../src/daemon/main.ts"
import { DEFAULT_SEND_POLICY, SendGuard } from "../../src/daemon/sendguard.ts"
import {
  BOSS,
  FAMILY,
  Client,
  auditLines,
  expectCode,
  netMessage,
  setup,
  teardown,
  type Rig,
} from "./helpers.ts"

async function agentToken(rig: Rig, profile: string): Promise<{ id: string; token: string }> {
  const human = await Client.connect(rig.addrFile)
  const res = (await human.request("token.create", { profile }, rig.humanToken)) as {
    id: string
    token: string
  }
  human.close()
  return res
}

test("auth failure: missing and bad tokens are denied", async () => {
  const rig = await setup()
  try {
    const c = await Client.connect(rig.addrFile)
    await expectCode(c.request("status"), "denied")
    await expectCode(c.request("status", {}, "wrong-token"), "denied")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("status and profiles.list work for human", async () => {
  const rig = await setup({ modes: { device: "rw", tui: "rw", cli: "rw", mcp: "rw" } })
  try {
    const c = await Client.connect(rig.addrFile)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.connected, true)
    assert.equal(st.send_allowed, true)
    assert.equal(st.profile, "human")
    assert.equal(st.mode, "rw")
    const profiles = (await c.request("profiles.list", {}, rig.humanToken)) as { name: string }[]
    assert.ok(profiles.some((p) => p.name === "human"))
    assert.ok(profiles.some((p) => p.name === "reader"))
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("scope filtering: agent chats hide out-of-scope chats and alias jids", async () => {
  const rig = await setup()
  try {
    const { token } = await agentToken(rig, "reader")
    const c = await Client.connect(rig.addrFile)
    const chats = (await c.request("chats", {}, token)) as Record<string, unknown>[]
    assert.equal(chats.length, 1)
    assert.equal(chats[0].name, FAMILY.name)
    assert.match(String(chats[0].chat), /^p_[0-9a-f]{8}$/)
    assert.ok(!JSON.stringify(chats).includes(FAMILY.id))
    assert.ok(!JSON.stringify(chats).includes(BOSS.id))

    // read on an in-scope chat returns projected messages with aliased sender
    const msgs = (await c.request("read", { chat: chats[0].chat }, token)) as Record<string, unknown>[]
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].text, "family secret text")
    assert.match(String(msgs[0].sender), /^p_[0-9a-f]{8}$/)
    assert.ok(!JSON.stringify(msgs).includes("15550000001"))

    // read on an out-of-scope chat is denied
    await expectCode(c.request("read", { chat: BOSS.id }, token), "denied")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("agent send, mark_read and draft.approve are denied and never reach the port", async () => {
  const rig = await setup()
  try {
    const { token } = await agentToken(rig, "drafter")
    const c = await Client.connect(rig.addrFile)
    await expectCode(c.request("send", { chat: FAMILY.id, text: "hi" }, token), "denied")
    await expectCode(c.request("mark_read", { chat: FAMILY.id, read: true }, token), "denied")

    const draft = (await c.request("draft.put", { chat: FAMILY.id, text: "agent draft" }, token)) as {
      id: string
    }
    await expectCode(c.request("draft.approve", { id: draft.id }, token), "denied")
    await expectCode(c.request("token.create", { profile: "reader" }, token), "denied")
    assert.equal(rig.net.sent.length, 0)
    assert.equal(rig.net.readMarks.length, 0)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("draft put by agent, approve by human sends once via the port", async () => {
  const rig = await setup({
    sendGuard: new SendGuard({ policy: { minIntervalS: 0, jitterS: 0 }, sleep: async () => {} }),
  })
  try {
    const { token } = await agentToken(rig, "drafter")
    const agent = await Client.connect(rig.addrFile)
    const draft = (await agent.request("draft.put", { chat: FAMILY.id, text: "see you monday" }, token)) as {
      id: string
      state: string
      revision: number
    }
    assert.equal(draft.state, "pending")

    const human = await Client.connect(rig.addrFile)
    const approved = (await human.request("draft.approve", { id: draft.id }, rig.humanToken)) as {
      state: string
    }
    assert.equal(approved.state, "sent")
    assert.equal(rig.net.sent.length, 1)
    assert.equal(rig.net.sent[0].chat, FAMILY.id)
    assert.equal(rig.net.sent[0].text, "see you monday")

    // approving again fails; nothing more was sent
    await expectCode(human.request("draft.approve", { id: draft.id }, rig.humanToken), "bad_request")
    assert.equal(rig.net.sent.length, 1)
    agent.close()
    human.close()
  } finally {
    await teardown(rig)
  }
})

test("incoming message stales a pending draft; approve then fails", async () => {
  const rig = await setup()
  try {
    const { token } = await agentToken(rig, "drafter")
    const agent = await Client.connect(rig.addrFile)
    const draft = (await agent.request("draft.put", { chat: FAMILY.id, text: "stale me" }, token)) as {
      id: string
    }
    const watcher = await Client.connect(rig.addrFile)
    await watcher.request("subscribe", {}, token)
    rig.net.push({ type: "message", message: netMessage({ id: "inc1", text: "new reply" }) })

    const ev = await watcher.nextEvent()
    assert.equal(ev.event, "draft.stale")
    const data = ev.data as { draft: { id: string; state: string } }
    assert.equal(data.draft.id, draft.id)
    assert.equal(data.draft.state, "stale")

    const human = await Client.connect(rig.addrFile)
    await expectCode(human.request("draft.approve", { id: draft.id }, rig.humanToken), "bad_request")
    assert.equal(rig.net.sent.length, 0)
    agent.close()
    watcher.close()
    human.close()
  } finally {
    await teardown(rig)
  }
})

test("subscribe fan-out filters events per profile", async () => {
  const rig = await setup()
  try {
    const { token } = await agentToken(rig, "reader")
    const agent = await Client.connect(rig.addrFile)
    await agent.request("subscribe", { events: ["message"] }, token)

    rig.net.push({ type: "message", message: netMessage({ id: "ok1", chat: FAMILY.id, chatName: FAMILY.name }) })
    const ev = await agent.nextEvent()
    assert.equal(ev.event, "message")
    const data = ev.data as { chat: string; message: Record<string, unknown> }
    assert.match(data.chat, /^p_[0-9a-f]{8}$/)
    assert.ok(!JSON.stringify(ev).includes(FAMILY.id))

    // out-of-scope chat: no event arrives
    rig.net.push({ type: "message", message: netMessage({ id: "no1", chat: BOSS.id, chatName: BOSS.name, text: "boss" }) })
    rig.net.push({ type: "message", message: netMessage({ id: "ok2", chat: FAMILY.id, chatName: FAMILY.name, text: "second" }) })
    const ev2 = await agent.nextEvent()
    const d2 = ev2.data as { message: { id?: string; text?: string } }
    assert.equal(d2.message.text, "second")
    agent.close()
  } finally {
    await teardown(rig)
  }
})

test("chats net event fans out and sync reaches the port", async () => {
  const rig = await setup()
  try {
    const c = await Client.connect(rig.addrFile)
    await c.request("subscribe", { events: ["chats"] }, rig.humanToken)
    rig.net.push({ type: "chats" })
    const ev = await c.nextEvent()
    assert.equal(ev.event, "chats")

    const res = (await c.request("sync", {}, rig.humanToken)) as { synced?: boolean }
    assert.equal(res.synced, true)
    assert.equal(rig.net.syncCalls, 1)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("sendguard rate limit rejects the second send inside the window", async () => {
  const guard = new SendGuard({
    policy: { minIntervalS: 0, jitterS: 0, maxPerMinute: 1 },
    now: () => 1000,
    wallNow: () => 1000,
    localHour: () => 12,
    sleep: async () => {},
  })
  const rig = await setup({ sendGuard: guard, modes: { device: "rw", tui: "rw", cli: "rw", mcp: "rw" } })
  try {
    const c = await Client.connect(rig.addrFile)
    await c.request("send", { chat: FAMILY.id, text: "first" }, rig.humanToken)
    await expectCode(c.request("send", { chat: FAMILY.id, text: "second" }, rig.humanToken), "denied")
    assert.equal(rig.net.sent.length, 1)
    assert.equal(rig.net.sent[0].text, "first")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("human send and mark_read reach the port", async () => {
  const guard = new SendGuard({ policy: { minIntervalS: 0, jitterS: 0 }, sleep: async () => {} })
  const rig = await setup({ sendGuard: guard, modes: { device: "rw", tui: "rw", cli: "rw", mcp: "rw" } })
  try {
    const c = await Client.connect(rig.addrFile)
    const res = (await c.request("send", { chat: FAMILY.id, text: "hello there", replyTo: "m1" }, rig.humanToken)) as {
      ok: boolean
    }
    assert.equal(res.ok, true)
    assert.deepEqual(rig.net.sent[0], { chat: FAMILY.id, text: "hello there", replyTo: "m1" })
    await c.request("mark_read", { chat: FAMILY.id, read: true }, rig.humanToken)
    assert.deepEqual(rig.net.readMarks[0], { chat: FAMILY.id, read: true })
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("audit log contains no message text and no raw jids", async () => {
  const rig = await setup({
    sendGuard: new SendGuard({ policy: { minIntervalS: 0, jitterS: 0 }, sleep: async () => {} }),
  })
  try {
    const { token } = await agentToken(rig, "drafter")
    const agent = await Client.connect(rig.addrFile)
    await agent.request("read", { chat: FAMILY.id }, token)
    await agent.request("draft.put", { chat: FAMILY.id, text: "draft body xyz" }, token)
    agent.close()

    const human = await Client.connect(rig.addrFile)
    await human.request("send", { chat: FAMILY.id, text: "secret outbound body" }, rig.humanToken)
    const drafts = (await human.request("draft.list", {}, rig.humanToken)) as { id: string }[]
    assert.equal(drafts.length, 1)
    human.close()
  } finally {
    await teardown(rig)
  }

  const raw = auditLines(rig.stateDir)
  assert.ok(raw.length > 0)
  const blob = JSON.stringify(raw)
  assert.ok(!blob.includes("family secret text"), "audit leaks message text")
  assert.ok(!blob.includes("draft body xyz"), "audit leaks draft text")
  assert.ok(!blob.includes("secret outbound body"), "audit leaks sent text")
  assert.ok(!blob.includes(FAMILY.id), "audit leaks raw jid")
  assert.ok(!blob.includes("15550000001"), "audit leaks raw sender")
})

test("sendPolicyFromEnv builds keys in canonical SendPolicy order without undefined overrides", () => {
  const empty = sendPolicyFromEnv({})
  assert.deepEqual(empty, {})
  assert.deepEqual(Object.keys(empty), [])

  const partial = sendPolicyFromEnv({ WA_QUIET_HOURS: "22-06", WA_MAX_PER_MINUTE: "9" })
  const partialKeys = ["maxPerMinute", "quietHours"]
  assert.deepEqual(Object.keys(partial), partialKeys)
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(partial))), partialKeys)
  for (const key of ["minIntervalS", "jitterS", "allowlistFile"] as const) {
    assert.equal(key in partial, false, `${key} must stay absent so SendGuard keeps its default`)
  }

  const full = sendPolicyFromEnv({
    WA_ALLOWLIST_FILE: "/tmp/allow.txt",
    WA_QUIET_HOURS: "23-8",
    WA_MAX_PER_MINUTE: "5",
    WA_JITTER_S: "2",
    WA_MIN_INTERVAL_S: "3",
  })
  const fullKeys = ["minIntervalS", "jitterS", "maxPerMinute", "quietHours", "allowlistFile"]
  assert.deepEqual(Object.keys(full), fullKeys)
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(full))), fullKeys)
  assert.deepEqual(full, {
    minIntervalS: 3,
    jitterS: 2,
    maxPerMinute: 5,
    quietHours: [23, 8],
    allowlistFile: "/tmp/allow.txt",
  })

  const merged = { ...DEFAULT_SEND_POLICY, ...partial }
  assert.equal(merged.minIntervalS, DEFAULT_SEND_POLICY.minIntervalS)
  assert.equal(merged.jitterS, DEFAULT_SEND_POLICY.jitterS)
  assert.equal(merged.maxPerMinute, 9)
  assert.equal(merged.allowlistFile, null)
})

test("health: human gets the full structured state, additive state on status", async () => {
  const rig = await setup()
  rig.net.healthState = "syncing"
  try {
    const c = await Client.connect(rig.addrFile)
    const h = (await c.request("health", {}, rig.humanToken)) as Record<string, any>
    assert.equal(h.v, 1)
    assert.equal(h.state, "syncing")
    assert.equal(h.send_allowed, true)
    assert.equal(h.profile, "human")
    assert.equal(h.account.jid, "15550001111@s.whatsapp.net")
    assert.equal(h.sync.history_progress, 40)
    assert.match(h.hint, /catching up/)
    assert.equal(h.diagnostics.state_dir, rig.stateDir)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.connected, true)
    assert.equal(st.state, "syncing")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("health: agents see the state but not the linked account, and cannot send", async () => {
  const rig = await setup()
  rig.net.healthState = "ready"
  try {
    const { token } = await agentToken(rig, "reader")
    const c = await Client.connect(rig.addrFile)
    const h = (await c.request("health", {}, token)) as Record<string, any>
    assert.equal(h.state, "ready")
    assert.equal(h.send_allowed, false)
    assert.equal(h.account, undefined)
    assert.equal(JSON.stringify(h).includes("15550001111"), false)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("health: an adapter without health is described from status", async () => {
  const rig = await setup()
  rig.net.connected = false
  try {
    const c = await Client.connect(rig.addrFile)
    const h = (await c.request("health", {}, rig.humanToken)) as Record<string, any>
    assert.equal(h.state, "disconnected")
    assert.equal(h.source, "status-fallback")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("health: sidecar unreachable is sidecar_down with the reason", async () => {
  const rig = await setup({
    network: async () => {
      throw new Error("connect ENOENT /tmp/none.sock")
    },
    reconnectMs: 10_000,
  })
  try {
    await new Promise((r) => setTimeout(r, 50))
    const c = await Client.connect(rig.addrFile)
    const h = (await c.request("health", {}, rig.humanToken)) as Record<string, any>
    assert.equal(h.state, "sidecar_down")
    assert.equal(h.source, "hub")
    assert.match(h.last_error.message, /ENOENT/)
    const st = (await c.request("status", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(st.connected, false)
    assert.equal(st.state, "sidecar_down")
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("auth.* routes to the network and refuses adapters without it", async () => {
  const rig = await setup()
  try {
    const c = await Client.connect(rig.addrFile)
    // FakeNet has no auth methods: the hub says it cannot link or unlink.
    await expectCode(c.request("auth.state", {}, rig.humanToken), "bad_request")
    await expectCode(c.request("auth.login", { mode: "qr" }, rig.humanToken), "bad_request")
    await expectCode(c.request("auth.logout", {}, rig.humanToken), "bad_request")
    // An agent may not touch the link at all.
    const { token } = await agentToken(rig, "reader")
    const agent = await Client.connect(rig.addrFile)
    await expectCode(agent.request("auth.state", {}, token), "denied")
    agent.close()
    // With the methods present the view passes through.
    const calls: string[] = []
    rig.net.authState = () => {
      calls.push("state")
      return Promise.resolve({ state: "linked", phone: "+100" })
    }
    rig.net.authLogin = (mode) => {
      calls.push(`login:${mode}`)
      return Promise.resolve({ state: "pairing", mode: "qr", qr: "qr-data" })
    }
    rig.net.authLogout = () => {
      calls.push("logout")
      return Promise.resolve({ state: "unlinked" })
    }
    const st = (await c.request("auth.state", {}, rig.humanToken)) as Record<string, unknown>
    assert.deepEqual(st, { state: "linked", phone: "+100" })
    const lg = (await c.request("auth.login", { mode: "qr" }, rig.humanToken)) as Record<string, unknown>
    assert.equal(lg.qr, "qr-data")
    const lo = (await c.request("auth.logout", {}, rig.humanToken)) as Record<string, unknown>
    assert.equal(lo.state, "unlinked")
    assert.deepEqual(calls, ["state", "login:qr", "logout"])
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("pin_chat and delete_messages are human-only; refresh and backfill follow read rules", async () => {
  const rig = await setup()
  try {
    const { token } = await agentToken(rig, "reader")
    const c = await Client.connect(rig.addrFile)
    await expectCode(c.request("pin_chat", { chat: FAMILY.id, pinned: true }, token), "denied")
    await expectCode(c.request("delete_messages", { chat: FAMILY.id, ids: ["m1"], mode: "me" }, token), "denied")

    // Refresh returns metadata only, so an agent may ask for it.
    const rf = (await c.request("refresh", { wait: false }, token)) as { state?: string }
    assert.equal(rf.state, "requested")

    // Backfill needs read permission on the chat, resolved through the alias.
    const chats = (await c.request("chats", {}, token)) as { chat: string }[]
    const alias = chats[0]?.chat ?? ""
    const bf = (await c.request("backfill", { chat: alias, wait: false }, token)) as { state?: string }
    assert.equal(bf.state, "requested")
    assert.equal(rig.net.backfillCalls[0]?.chat, FAMILY.id)
    await expectCode(c.request("backfill", { chat: BOSS.id, wait: false }, token), "denied")
    c.close()

    const h = await Client.connect(rig.addrFile)
    await h.request("pin_chat", { chat: FAMILY.id, pinned: true }, rig.humanToken)
    await h.request("delete_messages", { chat: FAMILY.id, ids: ["m1"], mode: "everyone" }, rig.humanToken)
    await h.request("backfill", { chat: FAMILY.id, count: 25, wait: false }, rig.humanToken)
    await h.request("refresh", { chats: 10, messagesPerChat: 10, wait: false }, rig.humanToken)
    h.close()
    assert.deepEqual(rig.net.pinCalls, [{ chat: FAMILY.id, pinned: true }])
    assert.deepEqual(rig.net.deleteCalls, [{ chat: FAMILY.id, ids: ["m1"], mode: "everyone" }])
    assert.equal(rig.net.backfillCalls.length, 2)
    assert.equal(rig.net.refreshCalls.length, 2)
    c.close()
  } finally {
    await teardown(rig)
  }
})

test("messages_deleted fans out the chat, the ids and the mode, then a chats refresh", async () => {
  const rig = await setup()
  try {
    const c = await Client.connect(rig.addrFile)
    await c.request("subscribe", { events: ["messages_deleted", "chats"] }, rig.humanToken)
    rig.net.push({ type: "messages_deleted", chat: FAMILY.id, ids: ["m1", "m2"], mode: "everyone" })
    const ev = await c.nextEvent()
    assert.equal(ev.event, "messages_deleted")
    assert.deepEqual(ev.data, { chat: FAMILY.id, ids: ["m1", "m2"], mode: "everyone" })
    const ev2 = await c.nextEvent()
    assert.equal(ev2.event, "chats")
    c.close()
  } finally {
    await teardown(rig)
  }
})
