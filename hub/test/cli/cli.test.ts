import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { HubClient, HubError, readToken } from "../../src/cli/hubclient.ts"
import { socketPath, tokenPath } from "../../src/cli/paths.ts"
import { startFakeHub, TOKEN, type FakeHub } from "./fake-hub.ts"

const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<RunResult> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8")
    })
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8")
    })
    child.on("close", (code) => resolveRun({ code: code ?? -1, stdout, stderr }))
  })
}

async function withHub<T>(opts: Parameters<typeof startFakeHub>[0], fn: (hub: FakeHub) => Promise<T>): Promise<T> {
  const hub = await startFakeHub(opts)
  return fn(hub).finally(() => hub.close())
}

test("paths: socketPath and tokenPath follow XDG_RUNTIME_DIR and XDG_STATE_HOME", () => {
  const prevRuntime = process.env.XDG_RUNTIME_DIR
  const prevState = process.env.XDG_STATE_HOME
  const prevSock = process.env.WA_SOCKET
  try {
    delete process.env.WA_SOCKET
    process.env.XDG_RUNTIME_DIR = "/run/user/42"
    process.env.XDG_STATE_HOME = "/home/u/.local/state"
    assert.equal(socketPath(), "/run/user/42/wa/hub.sock")
    assert.equal(tokenPath("reader"), "/home/u/.local/state/wa/reader.token")
    process.env.WA_SOCKET = "/tmp/custom.sock"
    assert.equal(socketPath(), "/tmp/custom.sock")
  } finally {
    if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = prevRuntime
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    if (prevSock === undefined) delete process.env.WA_SOCKET
    else process.env.WA_SOCKET = prevSock
  }
})

test("readToken: $WA_TOKEN wins, else the profile token file", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-state-"))
  const prevToken = process.env.WA_TOKEN
  const prevState = process.env.XDG_STATE_HOME
  try {
    process.env.XDG_STATE_HOME = dir
    delete process.env.WA_TOKEN
    assert.throws(() => readToken("reader"), HubError)
    mkdirSync(join(dir, "wa"), { recursive: true })
    writeFileSync(tokenPath("reader"), "  file-token\n")
    assert.equal(readToken("reader"), "file-token")
    process.env.WA_TOKEN = "env-token"
    assert.equal(readToken("reader"), "env-token")
  } finally {
    if (prevToken === undefined) delete process.env.WA_TOKEN
    else process.env.WA_TOKEN = prevToken
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    rmSync(dir, { recursive: true, force: true })
  }
})

test("status: JSON lines when piped, sends auth token", async () => {
  await withHub({}, async (hub) => {
    const res = await runCli(["status"], { WA_SOCKET: hub.path, WA_TOKEN: TOKEN })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.deepEqual(parsed, { connected: true, send_allowed: true, profile: "reader" })
    assert.equal(hub.requests[0]?.method, "health") // tried first; this hub predates it
    assert.equal(hub.requests[1]?.method, "status")
    assert.equal(hub.requests[0]?.auth, TOKEN)
  })
})

test("chats, read, search: call the protocol methods and stream JSON lines", async () => {
  await withHub({}, async (hub) => {
    const env = { WA_SOCKET: hub.path, WA_TOKEN: TOKEN }
    const chats = await runCli(["chats", "--limit", "10"], env)
    assert.equal(chats.code, 0)
    const chatRows = chats.stdout.trim().split("\n").map((l) => JSON.parse(l))
    assert.equal(chatRows.length, 2)
    assert.equal(chatRows[0].name, "family-ppas")
    assert.deepEqual(hub.requests.at(-1)?.params, { limit: 10 })

    const read = await runCli(["read", "p_1", "--limit", "5", "--before", "m9"], env)
    assert.equal(read.code, 0)
    const msgs = read.stdout.trim().split("\n").map((l) => JSON.parse(l))
    assert.equal(msgs.length, 2)
    assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", limit: 5, before: "m9" })

    const search = await runCli(["search", "monday", "--chat", "p_1", "--limit", "3"], env)
    assert.equal(search.code, 0)
    const hits = search.stdout.trim().split("\n").map((l) => JSON.parse(l))
    assert.equal(hits.length, 1)
    assert.deepEqual(hub.requests.at(-1)?.params, { query: "monday", chat: "p_1", limit: 3 })
  })
})

test("draft put, list, discard: agent-safe writes", async () => {
  await withHub({}, async (hub) => {
    const env = { WA_SOCKET: hub.path, WA_TOKEN: TOKEN }
    const put = await runCli(["draft", "put", "p_1", "see you monday at 8", "--reply-to", "m1", "--note", "check time"], env)
    assert.equal(put.code, 0)
    assert.equal(JSON.parse(put.stdout).id, "d1")
    assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", text: "see you monday at 8", replyTo: "m1", note: "check time" })

    const list = await runCli(["draft", "list", "--chat", "p_1"], env)
    assert.equal(list.code, 0)
    assert.equal(JSON.parse(list.stdout).state, "pending")
    assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1" })

    const discard = await runCli(["draft", "discard", "d1"], env)
    assert.equal(discard.code, 0)
    assert.equal(JSON.parse(discard.stdout).state, "discarded")
    assert.deepEqual(hub.requests.at(-1)?.params, { id: "d1" })
  })
})

test("send and token create: human-only methods", async () => {
  await withHub({}, async (hub) => {
    const env = { WA_SOCKET: hub.path, WA_TOKEN: TOKEN }
    const send = await runCli(["send", "p_1", "hello", "--reply-to", "m1"], env)
    assert.equal(send.code, 0)
    assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", text: "hello", replyTo: "m1" })

    const tok = await runCli(["token", "create", "--profile", "reader"], env)
    assert.equal(tok.code, 0)
    assert.equal(JSON.parse(tok.stdout).token, "new-token")
    assert.deepEqual(hub.requests.at(-1)?.params, { profile: "reader" })
  })
})

test("exit codes: 2 for denied, 3 for unavailable, 1 for other errors", async () => {
  await withHub({ errors: { read: { code: "denied", message: "profile forbids chat" } } }, async (hub) => {
    const env = { WA_SOCKET: hub.path, WA_TOKEN: TOKEN }
    const denied = await runCli(["read", "boss"], env)
    assert.equal(denied.code, 2)
    assert.match(denied.stderr, /profile forbids chat/)

    const bad = await runCli(["read"], env)
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /usage: wa read/)
  })

  await withHub({ errors: { status: { code: "bad_request", message: "nope" } } }, async (hub) => {
    const badReq = await runCli(["status"], { WA_SOCKET: hub.path, WA_TOKEN: TOKEN })
    assert.equal(badReq.code, 1)
  })

  const missing = await runCli(["status"], { WA_SOCKET: "/tmp/wa-definitely-missing.sock", WA_TOKEN: TOKEN, WA_AUTOSTART: "0" })
  assert.equal(missing.code, 3)
  assert.match(missing.stderr, /cannot reach hub/)
})

test("doctor reports hub reachability without PII", async () => {
  await withHub({}, async (hub) => {
    // Isolate the state dir so a real token file on the host cannot leak in.
    const state = mkdtempSync(join(tmpdir(), "wa-doctor-state-"))
    const res = await runCli(["doctor"], { WA_SOCKET: hub.path, WA_TOKEN: TOKEN, XDG_STATE_HOME: state }).finally(() =>
      rmSync(state, { recursive: true, force: true }),
    )
    assert.equal(res.code, 0)
    const info = JSON.parse(res.stdout)
    assert.equal(info.hub_reachable, true)
    assert.equal(info.connected, true)
    assert.equal(info.token_file_exists, false)
    assert.equal(info.env_token_set, true)
  })
})

test("watch streams NDJSON events to stdout until the hub closes", async () => {
  await withHub(
    {
      events: [
        { type: "message", message: { id: "m3", text: "hi" } },
        { type: "draft.put", draft: { id: "d2" } },
      ],
    },
    async (hub) => {
      const child = spawn(process.execPath, [MAIN, "watch", "--events", "message,draft.put"], {
        env: { ...process.env, WA_SOCKET: hub.path, WA_TOKEN: TOKEN, WA_AUTOSTART: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let sawInitial = false
      let sawReaction = false
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8")
        if (stdout.trim().split("\n").length >= 2) sawInitial = true
        if (stdout.includes("reaction")) sawReaction = true
      })
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for events: ${stdout}`)), 3000)
        const check = () => {
          if (sawInitial) {
            clearTimeout(timer)
            resolve()
          } else setTimeout(check, 20)
        }
        check()
      })
      hub.push({ type: "reaction", chat: "p_1", messageId: "m3", emoji: "ok", from: "p_a" })
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for reaction: ${stdout}`)), 3000)
        const check = () => {
          if (sawReaction) {
            clearTimeout(timer)
            resolve()
          } else setTimeout(check, 20)
        }
        check()
      })
      child.kill("SIGINT")
      const code = await new Promise<number>((r) => child.on("close", (c) => r(c ?? -1)))
      assert.equal(code, 0)
      const lines = stdout.trim().split("\n").map((l) => JSON.parse(l))
      assert.deepEqual(lines.map((e) => e.type), ["message", "draft.put", "reaction"])
      assert.deepEqual(hub.requests[0]?.params, { events: ["message", "draft.put"] })
    },
  )
})

test("HubClient maps error codes to exit codes", () => {
  assert.equal(new HubError("denied", "x").exitCode, 2)
  assert.equal(new HubError("unavailable", "x").exitCode, 3)
  assert.equal(new HubError("bad_request", "x").exitCode, 1)
  assert.equal(new HubError("not_found", "x").exitCode, 1)
  assert.equal(new HubError("internal", "x").exitCode, 1)
})

test("HubClient connects and calls directly", async () => {
  await withHub({}, async (hub) => {
    const c = new HubClient({ socket: hub.path, token: TOKEN })
    const res = await c.call("status")
    assert.deepEqual(res, { connected: true, send_allowed: true, profile: "reader" })
    c.close()
  })
})

test("status: rich human output for a hub with health (error state)", async () => {
  await withHub({ health: "error" }, async (hub) => {
    const res = await runCli(["--text", "status"], { WA_SOCKET: hub.path, WA_TOKEN: TOKEN })
    assert.equal(res.code, 0)
    assert.match(res.stdout, /^state: error$/m)
    assert.match(res.stdout, /^hint: Another client took over this session/m)
    assert.match(res.stdout, /^last_error: WhatsApp ended the session: stream replaced \[stream_replaced\].* permanent$/m)
    assert.match(res.stdout, /^hub_log: /m)
    assert.equal(hub.requests[0]?.method, "health")
  })
})

test("status --json: the health wire, a superset of the legacy shape", async () => {
  await withHub({ health: "reconnecting" }, async (hub) => {
    const res = await runCli(["status", "--json"], { WA_SOCKET: hub.path, WA_TOKEN: TOKEN })
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.state, "reconnecting")
    assert.equal(typeof parsed.connected, "boolean")
    assert.equal(typeof parsed.send_allowed, "boolean")
    assert.equal(parsed.profile, "reader")
    assert.equal(parsed.reconnect.attempt, 3)
    assert.equal(parsed.last_error.code, "connect_failed")
    assert.ok(parsed.hint.length > 0)
  })
})

test("status: a hub without health falls back to status", async () => {
  await withHub({}, async (hub) => {
    await runCli(["status"], { WA_SOCKET: hub.path, WA_TOKEN: TOKEN })
    assert.deepEqual(
      hub.requests.map((r) => r.method),
      ["health", "status"],
    )
  })
})
