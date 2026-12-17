import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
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
    // Every CLI run gets its own state, runtime and config dirs, so no test
    // can write to the host's default wa directories (and no run can start a
    // hub daemon against a live socket).
    const iso = mkdtempSync(join(tmpdir(), "wa-cli-"))
    const child = spawn(process.execPath, [MAIN, ...args], {
      env: {
        ...process.env,
        XDG_STATE_HOME: join(iso, "state"),
        XDG_RUNTIME_DIR: join(iso, "run"),
        XDG_CONFIG_HOME: join(iso, "cfg"),
        WA_SIDECAR_SOCKET: join(iso, "run", "sidecar.sock"),
        WA_SESSION_DB: join(iso, "state", "session.db"),
        WA_AUTOSTART: "0",
        ...env,
      },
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
    child.on("close", (code) => {
      rmSync(iso, { recursive: true, force: true })
      resolveRun({ code: code ?? -1, stdout, stderr })
    })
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
    assert.equal(hub.requests[0]?.method, "status")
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
      const iso = mkdtempSync(join(tmpdir(), "wa-cli-"))
      const child = spawn(process.execPath, [MAIN, "watch", "--events", "message,draft.put"], {
        env: {
          ...process.env,
          XDG_STATE_HOME: join(iso, "state"),
          XDG_RUNTIME_DIR: join(iso, "run"),
          XDG_CONFIG_HOME: join(iso, "cfg"),
          WA_SOCKET: hub.path,
          WA_TOKEN: TOKEN,
          WA_AUTOSTART: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stdout = ""
      let stderr = ""
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8")
      })
      const waiters: { match: (s: string) => boolean; resolve: () => void }[] = []
      // Event-driven rather than polled: a setTimeout loop starves under
      // Node 24's test runner and times out the whole file.
      const waitFor = (match: (s: string) => boolean, what: string) =>
        new Promise<void>((resolve, reject) => {
          if (match(stdout)) {
            resolve()
            return
          }
          const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}: ${stdout} ${stderr}`)), 5000)
          waiters.push({
            match,
            resolve: () => {
              clearTimeout(timer)
              resolve()
            },
          })
        })
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8")
        for (const w of waiters.slice()) {
          if (w.match(stdout)) {
            waiters.splice(waiters.indexOf(w), 1)
            w.resolve()
          }
        }
      })
      await waitFor((s) => s.trim().split("\n").filter(Boolean).length >= 2, "events")
      hub.push({ type: "reaction", chat: "p_1", messageId: "m3", emoji: "ok", from: "p_a" })
      await waitFor((s) => s.includes("reaction"), "reaction")
      child.kill("SIGINT")
      const code = await new Promise<number>((r) => child.on("close", (c) => r(c ?? -1)))
      rmSync(iso, { recursive: true, force: true })
      assert.equal(code, 0)
      const lines = stdout.trim().split("\n").map((l) => JSON.parse(l))
      assert.deepEqual(lines.map((e) => e.type), ["message", "draft.put", "reaction"])
      assert.deepEqual(hub.requests[0]?.params, { events: ["message", "draft.put"] })
    },
  )
})

function fileTree(root: string, base = root): { path: string; type: string }[] {
  if (!existsSync(root)) return []
  if (!statSync(root).isDirectory()) return [{ path: relative(base, root) || ".", type: "file" }]
  const out: { path: string; type: string }[] = []
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name)
    const stat = lstatSync(path)
    const item = stat.isDirectory() ? "directory" : stat.isSocket() ? "socket" : "file"
    out.push({ path: relative(base, path), type: item })
    if (stat.isDirectory()) out.push(...fileTree(path, base))
  }
  return out
}

test("unknown command rejects before ensureHub or any filesystem side effect", async () => {
  const iso = mkdtempSync(join(tmpdir(), "wa-cli-unknown-"))
  for (const part of ["home", "state", "run", "config", "tmp"]) mkdirSync(join(iso, part), { recursive: true })
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: join(iso, "home"),
    XDG_STATE_HOME: join(iso, "state"),
    XDG_RUNTIME_DIR: join(iso, "run"),
    XDG_CONFIG_HOME: join(iso, "config"),
    TMPDIR: join(iso, "tmp"),
    WA_SOCKET: join(iso, "run", "hub.sock"),
    WA_SIDECAR_SOCKET: join(iso, "run", "sidecar.sock"),
    WA_SESSION_DB: join(iso, "state", "session.db"),
    WA_SIDECAR_BIN: "",
    WA_AUTOSTART: "1",
  }
  try {
    const before = fileTree(iso)
    const res = await new Promise<RunResult>((resolveRun) => {
      const child = spawn(process.execPath, [MAIN, "release-unknown-command"], { env, stdio: ["ignore", "pipe", "pipe"] })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")))
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")))
      child.on("close", (code) => resolveRun({ code: code ?? -1, stdout, stderr }))
    })
    assert.equal(res.code, 1)
    assert.match(res.stderr, /unknown command "release-unknown-command"/)
    assert.deepEqual(fileTree(iso), before, "unknown command must not create daemons, sockets, pid files, tokens, logs, or session DBs")
    for (const rel of [
      "state/wa",
      "state/wa/hub.pid",
      "state/wa/hub.log",
      "run/hub.sock",
      "run/sidecar.sock",
      "state/session.db",
    ]) {
      assert.equal(existsSync(join(iso, rel)), false, `${rel} must not be created`)
    }
  } finally {
    rmSync(iso, { recursive: true, force: true })
  }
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
