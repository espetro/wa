// The MCP session as a process.
//
// The account a session acts as comes from the environment: the flag, then
// WA_PROFILE, then the selected account, then the human one. An agent session
// must not get the human's powers over the accounts, whatever credential it
// holds, so the tools that change the accounts are refused by the profile the
// session acts as, not only by the token it presents.
//
// Everything here runs the real CLI in an isolated HOME, config dir and state
// dir. No hub is started, no message is sent.

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { MAIN, isolatedCliEnv, makeIsoDir } from "./child-process.ts"

const HUMAN_TOKEN = "human-session-token"

interface Rpc {
  jsonrpc: string
  id: number
  method: string
  params?: Record<string, unknown>
}

interface Answer {
  isError?: boolean
  text: string
}

/** The answers of one session, by request id. */
function answers(stdout: string): Map<number, Answer> {
  const out = new Map<number, Answer>()
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let msg: unknown
    try {
      msg = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!msg || typeof msg !== "object") continue
    const rec = msg as { id?: unknown; result?: { isError?: unknown; content?: { text?: unknown }[] } }
    if (typeof rec.id !== "number" || !rec.result) continue
    const text = rec.result.content?.[0]?.text
    out.set(rec.id, {
      isError: rec.result.isError === true,
      text: typeof text === "string" ? text : "",
    })
  }
  return out
}

/** Run `wa mcp` with these requests on stdin and return what it answered. */
async function mcpSession(
  iso: string,
  env: Record<string, string | undefined>,
  requests: Rpc[],
): Promise<Map<number, Answer>> {
  const child = spawn(process.execPath, [MAIN, "mcp"], {
    env: isolatedCliEnv(iso, env),
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout?.setEncoding("utf8")
  child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk
  })
  for (const req of requests) child.stdin?.write(JSON.stringify(req) + "\n")
  child.stdin?.end()
  const code = await new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve(-1)
    }, 15_000)
    child.once("close", (c) => {
      clearTimeout(timer)
      resolve(c ?? -1)
    })
  })
  assert.notEqual(code, -1, `the MCP session did not end: ${stdout} ${stderr}`)
  return answers(stdout)
}

/** A session's setup: an isolated tree with a human credential and a profile. */
function setup(): { iso: string; config: string; cleanup: () => void } {
  const iso = makeIsoDir("wa-mcp-session-")
  const config = join(iso, "cfg", "wa")
  const state = join(iso, "state", "wa")
  mkdirSync(config, { recursive: true })
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, "human.token"), `${HUMAN_TOKEN}\n`, { mode: 0o600 })
  writeFileSync(join(config, "profiles.json"), JSON.stringify({ agent1: { read: { chats: ["Team*"] } } }, null, 2))
  return {
    iso,
    config,
    cleanup: () => {},
  }
}

/** The profiles file the session wrote. */
function readProfiles(config: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(config, "profiles.json"), "utf8")) as Record<string, unknown>
  } catch {
    return {}
  }
}

test("a session that acts as an agent account may not manage the accounts", async () => {
  const s = setup()
  try {
    const got = await mcpSession(s.iso, { WA_PROFILE: "agent1" }, [
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "wa_account_create", arguments: { account: "probe1" } },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "wa_account_delete", arguments: { account: "agent1" } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "wa_token_revoke", arguments: { id: "t1" } },
      },
    ])
    for (const id of [2, 3, 4]) {
      const answer = got.get(id)
      assert.ok(answer, `the session answered request ${id}`)
      assert.equal(answer.isError, true, `request ${id} should be refused: ${answer.text}`)
      assert.match(answer.text, /only the human session/)
      assert.match(answer.text, /agent1/)
    }
    const profiles = readProfiles(s.config)
    assert.equal(profiles.probe1, undefined, "no account was created")
    assert.ok(profiles.agent1, "the agent account is still there")
  } finally {
    s.cleanup()
  }
})

test("a session with no account named is the human one and may manage the accounts", async () => {
  const s = setup()
  try {
    const got = await mcpSession(s.iso, {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "wa_account_create", arguments: { account: "probe2" } },
      },
    ])
    const answer = got.get(2)
    assert.ok(answer, "the session answered")
    assert.equal(answer.isError, false, answer.text)
    const profiles = readProfiles(s.config)
    assert.ok(profiles.probe2, "the account was created")
    assert.ok(profiles.agent1, "the agent account is still there")
  } finally {
    s.cleanup()
  }
})

test("the account a session acts as is the current one", async () => {
  const s = setup()
  try {
    const got = await mcpSession(s.iso, { WA_PROFILE: "agent1" }, [
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "wa_account_list", arguments: {} },
      },
    ])
    const answer = got.get(2)
    assert.ok(answer, "the session answered")
    assert.equal(answer.isError, false, answer.text)
    const rows = JSON.parse(answer.text) as { name: string; current: boolean }[]
    assert.equal(rows.find((r) => r.name === "agent1")?.current, true, "the session's own account is current")
    assert.equal(rows.find((r) => r.name === "human")?.current, false, "the human is not the current one")
  } finally {
    s.cleanup()
  }
})
