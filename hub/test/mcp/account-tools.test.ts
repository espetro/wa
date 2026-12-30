// The MCP account and token tools.
//
// The boundary is the point of these tests: an agent session may read the
// accounts, and it may not create, change or remove one. The human session
// may. Nothing here sends a message, and the state dir is isolated.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { HubClient } from "../../src/cli/hubclient.ts"
import { handleRequest } from "../../src/cli/mcp.ts"
import { startFakeHub, type FakeHub } from "../cli/fake-hub.ts"

const HUMAN_TOKEN = "human-session-token"
const AGENT_TOKEN = "agent-session-token"

/** An isolated config dir and state dir, with a human token in the state dir. */
function isoState(): { config: string; state: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "wa-mcp-account-"))
  const config = join(dir, "config")
  const state = join(dir, "state")
  mkdirSync(join(config, "wa"), { recursive: true })
  mkdirSync(join(state, "wa"), { recursive: true })
  writeFileSync(join(state, "wa", "human.token"), `${HUMAN_TOKEN}\n`, { mode: 0o600 })
  const previousConfig = process.env.XDG_CONFIG_HOME
  const previousState = process.env.XDG_STATE_HOME
  process.env.XDG_CONFIG_HOME = config
  process.env.XDG_STATE_HOME = state
  return {
    config,
    state,
    cleanup: () => {
      if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previousConfig
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function callTool(client: HubClient, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const res = await handleRequest(client, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  })
  const result = res?.result as { isError: boolean; content: { text: string }[] }
  return { isError: result.isError, text: result.content[0]?.text ?? "" }
}

async function withHub<T>(token: string, fn: (hub: FakeHub) => Promise<T>): Promise<T> {
  const hub = await startFakeHub({ token })
  return fn(hub).finally(() => hub.close())
}

test("wa_account_list shows the accounts to an agent session", async () => {
  const iso = isoState()
  try {
    await withHub(AGENT_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: AGENT_TOKEN, profile: "assistant" })
      try {
        const res = await callTool(client, "wa_account_list", {})
        assert.equal(res.isError, false, res.text)
        const rows = JSON.parse(res.text) as { name: string; role: string; maySend: boolean }[]
        const human = rows.find((r) => r.name === "human")
        assert.ok(human, "the human account is listed")
        assert.equal(human.maySend, true)
        const assistant = rows.find((r) => r.name === "assistant")
        assert.ok(assistant, "the agent account is listed")
        assert.equal(assistant.maySend, false, "an agent account never may send")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("wa_account_status reports the state of one account", async () => {
  const iso = isoState()
  try {
    await withHub(AGENT_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: AGENT_TOKEN, profile: "assistant" })
      try {
        const res = await callTool(client, "wa_account_status", { account: "assistant" })
        assert.equal(res.isError, false, res.text)
        const rows = JSON.parse(res.text) as { name: string; state: string }[]
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.name, "assistant")
        assert.match(rows[0]!.state, /^(unpaired|pairing|linked|warming-up|logged-out|unknown)$/)
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("wa_account_status refuses an account that does not exist", async () => {
  const iso = isoState()
  try {
    await withHub(AGENT_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: AGENT_TOKEN, profile: "assistant" })
      try {
        const res = await callTool(client, "wa_account_status", { account: "nobody" })
        assert.equal(res.isError, true)
        assert.match(res.text, /no such account/)
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("an agent session may not create an account", async () => {
  const iso = isoState()
  try {
    await withHub(AGENT_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: AGENT_TOKEN, profile: "assistant" })
      try {
        const res = await callTool(client, "wa_account_create", { account: "robot", readChats: ["Team*"] })
        assert.equal(res.isError, true)
        assert.match(res.text, /only the human session/)
        const profiles = join(iso.config, "wa", "profiles.json")
        assert.equal(readFileSafe(profiles), "", "nothing was written")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("an agent session may not change, remove or select an account", async () => {
  const iso = isoState()
  try {
    await withHub(AGENT_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: AGENT_TOKEN, profile: "assistant" })
      try {
        for (const [tool, args] of [
          ["wa_account_update", { account: "assistant", readWindow: "30d" }],
          ["wa_account_delete", { account: "assistant" }],
          ["wa_account_select", { account: "assistant" }],
          ["wa_token_revoke", { id: "t1" }],
        ] as const) {
          const res = await callTool(client, tool, args as Record<string, unknown>)
          assert.equal(res.isError, true, `${tool} should be refused`)
          assert.match(res.text, /only the human session/)
        }
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("an agent session that holds the human credential is still refused", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      // The credential alone does not make the session human: the session
      // says which account it acts as, and that account is not the human one.
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN, profile: "assistant" })
      try {
        for (const [tool, args] of [
          ["wa_account_create", { account: "robot" }],
          ["wa_account_delete", { account: "assistant" }],
          ["wa_token_revoke", { id: "t1" }],
        ] as const) {
          const res = await callTool(client, tool, args as Record<string, unknown>)
          assert.equal(res.isError, true, `${tool} should be refused`)
          assert.match(res.text, /only the human session/)
          assert.match(res.text, /assistant/)
        }
        assert.equal(readFileSafe(join(iso.config, "wa", "profiles.json")), "", "nothing was written")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("the account the session acts as is the current one", async () => {
  const iso = isoState()
  try {
    await withHub(AGENT_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: AGENT_TOKEN, profile: "assistant" })
      try {
        const res = await callTool(client, "wa_account_list", {})
        assert.equal(res.isError, false, res.text)
        const rows = JSON.parse(res.text) as { name: string; current: boolean }[]
        assert.equal(rows.find((r) => r.name === "assistant")?.current, true, "the session's own account is current")
        assert.equal(rows.find((r) => r.name === "human")?.current, false, "the human is not the current one")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("the human session creates an account and the file keeps the shape the hub reads", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        const res = await callTool(client, "wa_account_create", {
          account: "assistant",
          readChats: ["Team*"],
          draftChats: ["Team*"],
        })
        assert.equal(res.isError, false, res.text)
        const written = JSON.parse(readFileSync(join(iso.config, "wa", "profiles.json"), "utf8"))
        assert.deepEqual(written, {
          assistant: { read: { chats: ["Team*"] }, draft: { chats: ["Team*"] } },
        })
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("the human session selects an account", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        const res = await callTool(client, "wa_account_select", { account: "human" })
        assert.equal(res.isError, false, res.text)
        const body = JSON.parse(res.text) as { account: string }
        assert.equal(body.account, "human")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("wa_token_list shows the tokens and wa_token_revoke takes one away", async () => {
  const iso = isoState()
  try {
    writeFileSync(
      join(iso.state, "wa", "tokens.json"),
      JSON.stringify({ tokens: { t1: { id: "t1", profile: "assistant", createdAt: 1, revokedAt: null } } }),
      { mode: 0o600 },
    )
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        const list = await callTool(client, "wa_token_list", {})
        assert.equal(list.isError, false, list.text)
        const tokens = JSON.parse(list.text) as { id: string; active: boolean }[]
        assert.equal(tokens[0]!.id, "t1")
        assert.equal(tokens[0]!.active, true)

        const revoke = await callTool(client, "wa_token_revoke", { id: "t1" })
        assert.equal(revoke.isError, false, revoke.text)
        const asked = hub.requests.find((r) => r.method === "token.revoke")
        assert.ok(asked, "the hub was asked to revoke")
        assert.deepEqual(asked.params, { id: "t1" })
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("the human token cannot be revoked", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        const res = await callTool(client, "wa_token_revoke", { id: "human" })
        assert.equal(res.isError, true)
        assert.match(res.text, /cannot be revoked/)
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("the account in use cannot be deleted", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        await callTool(client, "wa_account_create", { account: "bot" })
        await callTool(client, "wa_account_select", { account: "bot" })
        const res = await callTool(client, "wa_account_delete", { account: "bot" })
        assert.equal(res.isError, true)
        assert.match(res.text, /in use/)
        const profiles = JSON.parse(readFileSync(join(iso.config, "wa", "profiles.json"), "utf8"))
        assert.ok(profiles.bot, "the account is still there")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("wa_account_delete revokes the account's tokens before removing it", async () => {
  const iso = isoState()
  try {
    writeFileSync(
      join(iso.state, "wa", "tokens.json"),
      JSON.stringify({
        tokens: {
          t9: { id: "t9", profile: "bot", createdAt: 1, revokedAt: null },
          t8: { id: "t8", profile: "other", createdAt: 1, revokedAt: null },
        },
      }),
      { mode: 0o600 },
    )
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        await callTool(client, "wa_account_create", { account: "bot" })
        const res = await callTool(client, "wa_account_delete", { account: "bot" })
        assert.equal(res.isError, false, res.text)
        const body = JSON.parse(res.text) as { deleted: boolean; revokedTokens: string[] }
        assert.equal(body.deleted, true)
        assert.deepEqual(body.revokedTokens, ["t9"], "only the deleted account's token is revoked")
        const revoke = hub.requests.find((r) => r.method === "token.revoke")
        assert.ok(revoke, "the hub was asked to revoke")
        assert.deepEqual(revoke.params, { id: "t9" })
        const profiles = JSON.parse(readFileSync(join(iso.config, "wa", "profiles.json"), "utf8"))
        assert.equal(profiles.bot, undefined, "the account is gone")
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("wa_account_update changes only the named capabilities", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        await callTool(client, "wa_account_create", {
          account: "bot",
          readChats: ["Team*"],
          draftChats: ["Team*"],
        })
        const res = await callTool(client, "wa_account_update", {
          account: "bot",
          readWindow: "30d",
          // An unknown field name is not a capability and must be dropped.
          readFields: ["text", "bogus"],
        })
        assert.equal(res.isError, false, res.text)
        const written = JSON.parse(readFileSync(join(iso.config, "wa", "profiles.json"), "utf8"))
        assert.deepEqual(written.bot, {
          read: { chats: ["Team*"], window: "30d", fields: ["text"] },
          draft: { chats: ["Team*"] },
        })
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

test("no account tool sends a message", async () => {
  const iso = isoState()
  try {
    await withHub(HUMAN_TOKEN, async (hub) => {
      const client = new HubClient({ socket: hub.path, token: HUMAN_TOKEN })
      try {
        await callTool(client, "wa_account_create", { account: "assistant" })
        await callTool(client, "wa_account_update", { account: "assistant", readWindow: "30d" })
        await callTool(client, "wa_account_delete", { account: "assistant" })
        await callTool(client, "wa_token_revoke", { id: "t1" })
        assert.equal(hub.requests.filter((r) => r.method === "send").length, 0)
      } finally {
        client.close()
      }
    })
  } finally {
    iso.cleanup()
  }
})

function readFileSafe(path: string): string {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return ""
  }
}
