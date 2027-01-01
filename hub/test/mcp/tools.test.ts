// The MCP tool dispatch: argument validation, parameter shaping, protocol
// negotiation and the tools/list decoration.
//
// The account and token boundary lives in account-tools.test.ts; this file
// covers the read/draft tools and the JSON-RPC surface around them. The fake
// hub records every request, so a test can prove a bad call never reached it.

import assert from "node:assert/strict"
import { test } from "node:test"

import { HubClient } from "../../src/cli/hubclient.ts"
import { handleRequest, negotiateProtocolVersion, TOOLS } from "../../src/cli/mcp.ts"
import { startFakeHub, TOKEN, type FakeHub } from "../cli/fake-hub.ts"

async function withHub<T>(opts: Parameters<typeof startFakeHub>[0], fn: (hub: FakeHub) => Promise<T>): Promise<T> {
  const hub = await startFakeHub(opts)
  return fn(hub).finally(() => hub.close())
}

async function call(client: HubClient, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const res = await handleRequest(client, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })
  const result = res?.result as { isError: boolean; content: { text: string }[] }
  return { isError: result.isError, text: result.content[0]?.text ?? "" }
}

test("wa_read, wa_search, wa_draft_put and wa_draft_discard refuse missing arguments before any hub call", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      for (const [tool, args, want] of [
        ["wa_read", {}, /needs a chat/],
        ["wa_search", {}, /needs a query/],
        ["wa_draft_put", { text: "hi" }, /needs a chat/],
        ["wa_draft_put", { chat: "p_1" }, /needs a text/],
        ["wa_draft_discard", {}, /needs a draft id/],
        ["wa_backfill", {}, /needs a chat/],
      ] as const) {
        const res = await call(client, tool, args as Record<string, unknown>)
        assert.equal(res.isError, true, `${tool} ${JSON.stringify(args)} should fail`)
        assert.match(res.text, want)
      }
      assert.equal(hub.requests.length, 0, "no refused call reached the hub")
    } finally {
      client.close()
    }
  })
})

test("the read and draft tools shape their hub parameters", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      await call(client, "wa_chats", {})
      assert.deepEqual(hub.requests.at(-1)?.params, { limit: 20 })

      await call(client, "wa_chats", { limit: 7.9 })
      assert.deepEqual(hub.requests.at(-1)?.params, { limit: 7 })

      await call(client, "wa_read", { chat: "family", limit: 5, before: "m9" })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "family", limit: 5, before: "m9" })

      await call(client, "wa_read", { chat: "family" })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "family", limit: 30 })

      await call(client, "wa_search", { query: "saturday", chat: "p_1", limit: 3 })
      assert.deepEqual(hub.requests.at(-1)?.params, { query: "saturday", limit: 3, chat: "p_1" })

      await call(client, "wa_refresh", {})
      assert.deepEqual(hub.requests.at(-1)?.params, { wait: true })

      await call(client, "wa_refresh", { chats: 20, messagesPerChat: 15, wait: false })
      assert.deepEqual(hub.requests.at(-1)?.params, { chats: 20, messagesPerChat: 15, wait: false })

      await call(client, "wa_backfill", { chat: "family", count: 25 })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "family", count: 25, wait: true })

      await call(client, "wa_draft_put", { chat: "p_1", text: "hi", replyTo: "m2", note: "for review" })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", text: "hi", replyTo: "m2", note: "for review" })

      await call(client, "wa_draft_put", { chat: "p_1", text: "hi" })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", text: "hi" })

      await call(client, "wa_draft_list", { chat: "p_1" })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1" })

      await call(client, "wa_draft_discard", { id: "d1" })
      assert.deepEqual(hub.requests.at(-1)?.params, { id: "d1" })
    } finally {
      client.close()
    }
  })
})

test("non-numeric limits fall back to the defaults", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      await call(client, "wa_chats", { limit: "lots" })
      assert.deepEqual(hub.requests.at(-1)?.params, { limit: 20 })
      await call(client, "wa_read", { chat: "p_1", limit: Number.NaN })
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", limit: 30 })
    } finally {
      client.close()
    }
  })
})

test("wa_account_list with an unknown account answers not_found", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      const res = await call(client, "wa_account_list", { account: "nobody" })
      assert.equal(res.isError, true)
      assert.match(res.text, /no such account/)
    } finally {
      client.close()
    }
  })
})

test("negotiateProtocolVersion echoes a known version and answers the newest otherwise", () => {
  assert.equal(negotiateProtocolVersion("2025-03-26"), "2025-03-26")
  assert.equal(negotiateProtocolVersion("2025-06-18"), "2025-06-18")
  assert.equal(negotiateProtocolVersion("2025-11-25"), "2025-11-25")
  assert.equal(negotiateProtocolVersion("1999-01-01"), "2025-11-25")
  assert.equal(negotiateProtocolVersion(""), "2025-11-25")
  assert.equal(negotiateProtocolVersion(undefined), "2025-11-25")
  assert.equal(negotiateProtocolVersion(42), "2025-11-25")
})

test("tools/list advertises the title, annotations and output schema of every tool", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      const res = await handleRequest(client, { jsonrpc: "2.0", id: 2, method: "tools/list" })
      const tools = (res?.result as { tools: Record<string, any>[] }).tools
      assert.equal(tools.length, TOOLS.length)
      const byName = new Map(tools.map((t) => [t.name as string, t]))
      for (const def of TOOLS) {
        const entry = byName.get(def.name)
        assert.ok(entry, `${def.name} is listed`)
        assert.equal(entry.title, def.title)
        assert.deepEqual(entry.annotations, def.annotations)
        if (def.outputSchema) assert.deepEqual(entry.outputSchema, def.outputSchema)
      }
      // The hints have to be honest: read tools are read-only, the draft
      // discard is the only destructive one, and nothing claims openWorld.
      assert.equal(byName.get("wa_status")?.annotations?.readOnlyHint, true)
      assert.equal(byName.get("wa_draft_discard")?.annotations?.destructiveHint, true)
      assert.equal(byName.get("wa_draft_put")?.annotations?.readOnlyHint, false)
      for (const entry of tools) {
        assert.equal(entry.annotations?.openWorldHint, false)
      }
    } finally {
      client.close()
    }
  })
})

test("initialize negotiates the version the client asked for", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      for (const [requested, answered] of [
        ["2025-03-26", "2025-03-26"],
        ["2025-11-25", "2025-11-25"],
        ["2099-01-01", "2025-11-25"],
      ] as const) {
        const res = await handleRequest(client, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: requested },
        })
        assert.equal((res?.result as { protocolVersion: string }).protocolVersion, answered)
      }
    } finally {
      client.close()
    }
  })
})
