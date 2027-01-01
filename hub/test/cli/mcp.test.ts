import assert from "node:assert/strict"
import { test } from "node:test"
import { HubClient } from "../../src/cli/hubclient.ts"
import { handleRequest, TOOLS } from "../../src/cli/mcp.ts"
import { spawnCli } from "./child-process.ts"
import { startFakeHub, TOKEN, type FakeHub } from "./fake-hub.ts"

async function withHub<T>(opts: Parameters<typeof startFakeHub>[0], fn: (hub: FakeHub) => Promise<T>): Promise<T> {
  const hub = await startFakeHub(opts)
  return fn(hub).finally(() => hub.close())
}

test("MCP tool list has NO send or approve tool", () => {
  const names = TOOLS.map((t) => t.name)
  assert.deepEqual(names, [
    "wa_status",
    "wa_chats",
    "wa_read",
    "wa_search",
    "wa_refresh",
    "wa_backfill",
    "wa_draft_put",
    "wa_draft_list",
    "wa_draft_discard",
    "wa_account_list",
    "wa_account_status",
    "wa_account_select",
    "wa_account_create",
    "wa_account_update",
    "wa_account_delete",
    "wa_token_list",
    "wa_token_revoke",
  ])
  for (const name of names) {
    assert.ok(!name.includes("send"), `forbidden tool ${name}`)
    assert.ok(!name.includes("approve"), `forbidden tool ${name}`)
  }
  for (const tool of TOOLS.filter((t) => t.name.startsWith("wa_draft_"))) {
    assert.match(tool.description, /reviewed and sent by the human/)
  }
})

test("MCP handshake, tools/list and tools/call over handleRequest", async () => {
  await withHub({}, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      const init = await handleRequest(client, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      })
      assert.equal(init?.jsonrpc, "2.0")
      assert.equal(init?.id, 1)
      assert.equal((init?.result as { protocolVersion: string }).protocolVersion, "2025-03-26")

      const note = await handleRequest(client, { jsonrpc: "2.0", method: "notifications/initialized" })
      assert.equal(note, null)

      const list = await handleRequest(client, { jsonrpc: "2.0", id: 2, method: "tools/list" })
      const tools = (list?.result as { tools: { name: string }[] }).tools
      assert.equal(tools.length, TOOLS.length)

      const status = await handleRequest(client, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "wa_status", arguments: {} },
      })
      const statusResult = status?.result as { content: { type: string; text: string }[]; isError: boolean }
      assert.equal(statusResult.isError, false)
      // a hub without `health`: the legacy shape, still carrying the device state
      assert.deepEqual(JSON.parse(statusResult.content[0]!.text), {
        connected: true,
        send_allowed: true,
        profile: "reader",
        loggedOut: false,
        sidecar: "connected",
      })

      const put = await handleRequest(client, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wa_draft_put", arguments: { chat: "p_1", text: "see you monday", note: "draft only" } },
      })
      assert.equal((put?.result as { isError: boolean }).isError, false)
      assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", text: "see you monday", note: "draft only" })

      const sendAttempt = await handleRequest(client, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "wa_send", arguments: { chat: "p_1", text: "hi" } },
      })
      assert.equal((sendAttempt?.result as { isError: boolean }).isError, true)
      assert.ok(!hub.requests.some((r) => r.method === "send"))
    } finally {
      client.close()
    }
  })
})

test("MCP wa_status exposes loggedOut and action when the device was logged out", async () => {
  await withHub({
    status: { connected: false, send_allowed: false, profile: "default", logged_out: true },
  }, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      const status = await handleRequest(client, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "wa_status", arguments: {} },
      })
      const statusResult = status?.result as { content: { type: string; text: string }[]; isError: boolean }
      assert.equal(statusResult.isError, false)
      const payload = JSON.parse(statusResult.content[0]!.text)
      assert.deepEqual(payload, {
        connected: false,
        send_allowed: false,
        profile: "default",
        loggedOut: true,
        sidecar: "up",
        action: "unlink the device on your phone, then run `wa pair --force` again",
      })
    } finally {
      client.close()
    }
  })
})

test("MCP tools/call maps hub denied errors to isError", async () => {
  await withHub({ errors: { "draft.put": { code: "denied", message: "profile may not draft here" } } }, async (hub) => {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    try {
      const res = await handleRequest(client, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "wa_draft_put", arguments: { chat: "boss", text: "hi" } },
      })
      const result = res?.result as { isError: boolean; content: { text: string }[] }
      assert.equal(result.isError, true)
      assert.match(result.content[0]!.text, /denied: profile may not draft here/)
    } finally {
      client.close()
    }
  })
})

test("MCP stdio end-to-end: `wa mcp` over pipes", async () => {
  await withHub({}, async (hub) => {
    const proc = spawnCli(["mcp", "--profile", "reader"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }, { stdin: "pipe" })
    const { child } = proc
    try {
      const responses = new Map<number, Record<string, unknown>>()
      let buf = ""
      child.stdout!.setEncoding("utf8")
      child.stdout!.on("data", (chunk: string) => {
        buf += chunk
        let nl = buf.indexOf("\n")
        while (nl >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          if (line.trim()) {
            const msg = JSON.parse(line)
            responses.set(msg.id, msg)
          }
          nl = buf.indexOf("\n")
        }
      })
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }) + "\n")
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n")
      child.stdin!.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "wa_draft_list", arguments: {} },
        }) + "\n",
      )
      child.stdin!.end()

      const exit = await proc.done
      assert.equal(exit.code, 0, proc.stderr())
      assert.equal((responses.get(1)?.result as { protocolVersion: string }).protocolVersion, "2025-03-26")
      const tools = (responses.get(2)?.result as { tools: { name: string }[] }).tools
      assert.ok(!tools.some((t) => t.name.includes("send")))
      const drafts = (responses.get(3)?.result as { content: { text: string }[] }).content
      assert.equal(JSON.parse(drafts[0]!.text)[0].id, "d1")
    } finally {
      await proc.dispose()
    }
  })
})

test("MCP stdio answers a malformed line on id null and exits nonzero", async () => {
  await withHub({}, async (hub) => {
    const proc = spawnCli(["mcp", "--profile", "reader"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }, { stdin: "pipe" })
    const { child } = proc
    try {
      const responses: Record<string, unknown>[] = []
      child.stdout!.setEncoding("utf8")
      child.stdout!.on("data", (chunk: string) => {
        for (const line of chunk.split("\n")) {
          if (line.trim()) responses.push(JSON.parse(line))
        }
      })
      child.stdin!.write("this is not json\n")
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }) + "\n")
      child.stdin!.end()

      const exit = await proc.done
      // The exchange failed, so the session reports it in its exit code even
      // though it kept answering afterwards.
      assert.equal(exit.code, 1)
      const parseError = responses.find((r) => r.id === null)
      assert.ok(parseError, `expected a parse error on id null: ${JSON.stringify(responses)}`)
      assert.equal((parseError.error as { code: number }).code, -32700)
      const init = responses.find((r) => r.id === 7)
      assert.ok(init?.result, "the session kept answering after the malformed line")
    } finally {
      await proc.dispose()
    }
  })
})

test("wa_status returns the structured health, summary and hint, read-only", async () => {
  const hub = await startFakeHub({ health: "logged_out" })
  try {
    const client = new HubClient({ socket: hub.path, token: TOKEN })
    const res = await handleRequest(client, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "wa_status", arguments: {} },
    })
    const r = res?.result as { isError: boolean; content: { text: string }[]; structuredContent: Record<string, any> }
    assert.equal(r.isError, false)
    const body = JSON.parse(r.content[0]!.text)
    assert.deepEqual(body, r.structuredContent)
    assert.equal(body.state, "logged_out")
    assert.equal(body.logged_in, false)
    assert.match(body.hint, /wa pair/)
    assert.match(body.summary, /^logged_out since /)
    assert.equal(body.v, 1)
    assert.equal(body.send_allowed, true)
    assert.deepEqual([...new Set(hub.requests.map((q) => q.method))], ["health"])
    client.close()
  } finally {
    hub.close()
  }
})
