import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { test } from "node:test"
import { HubClient, HubError, readToken } from "../../src/cli/hubclient.ts"
import { hubAddrPath, socketPath, tokenPath } from "../../src/cli/paths.ts"
import { makeIsoDir, runCli, spawnCli, stopChild } from "./child-process.ts"
import { startFakeHub, TOKEN, TRANSPORT_TOKEN, type FakeHub } from "./fake-hub.ts"

async function withHub<T>(opts: Parameters<typeof startFakeHub>[0], fn: (hub: FakeHub) => Promise<T>): Promise<T> {
  const hub = await startFakeHub(opts)
  return fn(hub).finally(() => hub.close())
}

test("paths: the endpoint file and the token file follow XDG_STATE_HOME", () => {
  const prevState = process.env.XDG_STATE_HOME
  const prevHub = process.env.WA_HUB_ADDR
  const prevSock = process.env.WA_SOCKET
  try {
    delete process.env.WA_HUB_ADDR
    delete process.env.WA_SOCKET
    process.env.XDG_STATE_HOME = "/home/u/.local/state"
    assert.equal(socketPath(), "/home/u/.local/state/wa/hub.addr")
    assert.equal(hubAddrPath(), "/home/u/.local/state/wa/hub.addr")
    assert.equal(tokenPath("reader"), "/home/u/.local/state/wa/reader.token")
    process.env.WA_HUB_ADDR = "/tmp/custom.addr"
    assert.equal(hubAddrPath(), "/tmp/custom.addr")
    // The legacy name still points at the endpoint file.
    delete process.env.WA_HUB_ADDR
    process.env.WA_SOCKET = "/tmp/custom.addr"
    assert.equal(hubAddrPath(), "/tmp/custom.addr")
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    if (prevHub === undefined) delete process.env.WA_HUB_ADDR
    else process.env.WA_HUB_ADDR = prevHub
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
    const res = await runCli(["status"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.deepEqual(parsed, {
      connected: true,
      send_allowed: true,
      profile: "reader",
      loggedOut: false,
      sidecar: "connected",
    })
    assert.equal(hub.requests[0]?.method, "health") // tried first; this hub predates it
    assert.equal(hub.requests[1]?.method, "status")
    assert.equal(hub.requests[0]?.auth, TOKEN)
  })
})

test("status: JSON includes loggedOut and action when the device was logged out", async () => {
  await withHub({
    status: { connected: false, send_allowed: false, profile: "default", logged_out: true },
  }, async (hub) => {
    const res = await runCli(["status", "--json"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
    assert.equal(res.code, 0)
    const parsed = JSON.parse(res.stdout)
    assert.deepEqual(parsed, {
      connected: false,
      send_allowed: false,
      profile: "default",
      loggedOut: true,
      sidecar: "up",
      action: "unlink the device on your phone, then run `wa pair --force` again",
    })
  })
})

test("chats, read, search: call the protocol methods and stream JSON lines", async () => {
  await withHub({}, async (hub) => {
    const env = { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }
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
    const env = { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }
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
    const env = { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }
    const send = await runCli(["send", "p_1", "hello", "--reply-to", "m1"], env)
    assert.equal(send.code, 0)
    assert.deepEqual(hub.requests.at(-1)?.params, { chat: "p_1", text: "hello", replyTo: "m1" })

    const tok = await runCli(["token", "create", "--profile", "reader"], env)
    assert.equal(tok.code, 0)
    assert.equal(JSON.parse(tok.stdout).token, "new-token")
    assert.deepEqual(hub.requests.at(-1)?.params, { profile: "reader" })
  })
})

test("unlink calls auth.logout on the hub", async () => {
  await withHub({}, async (hub) => {
    const env = { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }
    const res = await runCli(["unlink"], env)
    assert.equal(res.code, 0)
    // Piped stdout gets the JSON view; the human line only prints on a TTY.
    assert.deepEqual(JSON.parse(res.stdout), { state: "unlinked" })
    assert.equal(hub.requests.at(-1)?.method, "auth.logout")
  })
})

test("exit codes: 2 for denied, 3 for unavailable, 1 for other errors", async () => {
  await withHub({ errors: { read: { code: "denied", message: "profile forbids chat" } } }, async (hub) => {
    const env = { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN }
    const denied = await runCli(["read", "boss"], env)
    assert.equal(denied.code, 2)
    assert.match(denied.stderr, /profile forbids chat/)

    const bad = await runCli(["read"], env)
    assert.equal(bad.code, 1)
    assert.match(bad.stderr, /usage: wa read/)
  })

  await withHub({ errors: { status: { code: "bad_request", message: "nope" } } }, async (hub) => {
    const badReq = await runCli(["status"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
    assert.equal(badReq.code, 1)
  })

  // No endpoint file at all: the message names the path it looked at and the
  // command that repairs it.
  const missing = await runCli(["status"], {
    WA_HUB_ADDR: "/tmp/wa-definitely-missing.addr",
    WA_TOKEN: TOKEN,
    WA_AUTOSTART: "0",
  })
  assert.equal(missing.code, 3)
  assert.match(missing.stderr, /has published no endpoint/)
  assert.match(missing.stderr, /\/tmp\/wa-definitely-missing\.addr/)
  assert.match(missing.stderr, /wa daemon start/)
})

test("doctor reports hub reachability without PII", async () => {
  await withHub({}, async (hub) => {
    // Isolate the state dir so a real token file on the host cannot leak in.
    const state = mkdtempSync(join(tmpdir(), "wa-doctor-state-"))
    const res = await runCli(["doctor"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN, XDG_STATE_HOME: state }).finally(() =>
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

test("watch streams NDJSON events to stdout until interrupted", async () => {
  await withHub(
    {
      events: [
        { type: "message", message: { id: "m3", text: "hi" } },
        { type: "draft.put", draft: { id: "d2" } },
      ],
    },
    async (hub) => {
      const proc = spawnCli(["watch", "--events", "message,draft.put"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
      try {
        await proc.waitFor((s) => s.trim().split("\n").filter(Boolean).length >= 2, "initial events")
        hub.push({ type: "reaction", chat: "p_1", messageId: "m3", emoji: "ok", from: "p_a" })
        await proc.waitFor((s) => s.includes("reaction"), "reaction")
        const exit = await proc.stop("SIGINT")
        assert.equal(exit.code, 0, proc.stderr())
        const lines = proc.stdout().trim().split("\n").map((l) => JSON.parse(l))
        assert.deepEqual(lines.map((e) => e.type), ["message", "draft.put", "reaction"])
        assert.deepEqual(hub.requests[0]?.params, { events: ["message", "draft.put"] })
      } finally {
        // Unconditional: a timeout or failed assertion above must never leave
        // `wa watch` alive or keep fake-hub's server.close() waiting on it.
        await proc.dispose()
      }
    },
  )
})

test("subscribe: events that arrive in the same chunk as the ack are not lost", async () => {
  await withHub(
    {
      coalesceSubscribeEvents: true,
      events: [{ type: "message", message: { id: "m9", text: "hi" } }],
    },
    async (hub) => {
      const client = new HubClient({ socket: hub.path, token: TOKEN, timeoutMs: 5000 })
      const seen: Record<string, unknown>[] = []
      try {
        await client.subscribe(undefined, (ev) => seen.push(ev))
        const deadline = Date.now() + 5000
        while (seen.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20))
        }
        assert.equal(seen.length, 1, "the coalesced event was dropped")
        assert.equal((seen[0]?.message as { id?: string } | undefined)?.id, "m9")
      } finally {
        client.close()
      }
    },
  )
})

test("watch: events coalesced with the subscribe ack still reach stdout", async () => {
  await withHub(
    {
      coalesceSubscribeEvents: true,
      events: [
        { type: "message", message: { id: "m3", text: "hi" } },
        { type: "draft.put", draft: { id: "d2" } },
      ],
    },
    async (hub) => {
      const proc = spawnCli(["watch"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
      try {
        await proc.waitFor((s) => s.trim().split("\n").filter(Boolean).length >= 2, "initial events")
        const exit = await proc.stop("SIGINT")
        assert.equal(exit.code, 0, proc.stderr())
        const lines = proc.stdout().trim().split("\n").map((l) => JSON.parse(l))
        assert.deepEqual(lines.map((e) => e.type), ["message", "draft.put"])
      } finally {
        await proc.dispose()
      }
    },
  )
})

test("watch exits when the hub closes right after the subscribe ack", async () => {
  await withHub({ closeAfterSubscribe: true }, async (hub) => {
    const proc = spawnCli(["watch"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
    try {
      const exit = await proc.done
      assert.equal(exit.code, 3)
      assert.match(proc.stderr(), /hub closed the connection/)
    } finally {
      await proc.dispose()
    }
  })
})

test("a timed-out watch wait still reaps the child and closes the fake hub", async () => {
  const hub = await startFakeHub({})
  const proc = spawnCli(["watch"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
  const pid = proc.child.pid
  assert.ok(pid)
  await assert.rejects(proc.waitFor(() => false, "events that never arrive", 200), /timeout after 200ms/)
  await proc.dispose()
  await hub.close()
  assert.throws(() => process.kill(pid, 0), /ESRCH/)
})

test("stopChild escalates to SIGKILL when a child ignores SIGINT", async () => {
  const child = spawn(process.execPath, ["-e", 'process.on("SIGINT", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  const pid = child.pid
  assert.ok(pid)
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = ""
      const timer = setTimeout(() => rejectReady(new Error("stubborn child did not become ready")), 5000)
      child.stdout!.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8")
        if (buf.includes("ready\n")) {
          clearTimeout(timer)
          resolveReady()
        }
      })
      child.once("error", rejectReady)
      child.once("close", (code) => rejectReady(new Error(`stubborn child exited early: ${code}`)))
    })
    const exit = await stopChild(child, "SIGINT", 200)
    assert.equal(exit.signal, "SIGKILL")
    assert.throws(() => process.kill(pid, 0), /ESRCH/)
  } finally {
    await stopChild(child, "SIGKILL", 1000)
  }
})

test("fake hub close destroys open client sockets instead of hanging", async () => {
  const hub = await startFakeHub({})
  const sock = createConnection({ host: hub.endpoint.host, port: hub.endpoint.port })
  try {
    await new Promise<void>((resolveOpen, rejectOpen) => {
      sock.once("connect", resolveOpen)
      sock.once("error", rejectOpen)
    })
    // The transport token opens the connection; the NDJSON framing follows it.
    sock.write(`token ${TRANSPORT_TOKEN}\n`)
    sock.write(JSON.stringify({ id: 1, method: "subscribe", params: {}, auth: TOKEN }) + "\n")
    await new Promise<void>((resolveSub, rejectSub) => {
      const timer = setTimeout(() => rejectSub(new Error("no subscribe ack")), 2000)
      sock.once("data", () => {
        clearTimeout(timer)
        resolveSub()
      })
    })
    await Promise.race([
      hub.close(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("hub.close hung on open socket")), 2000)),
    ])
  } finally {
    sock.destroy()
    await hub.close()
  }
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
  const iso = makeIsoDir("wa-cli-unknown-")
  const env: Record<string, string | undefined> = {
    HOME: join(iso, "home"),
    XDG_STATE_HOME: join(iso, "state"),
    XDG_RUNTIME_DIR: join(iso, "run"),
    XDG_CONFIG_HOME: join(iso, "cfg"),
    TMPDIR: join(iso, "tmp"),
    WA_HUB_ADDR: join(iso, "run", "hub.addr"),
    WA_SIDECAR_ADDR: join(iso, "run", "sidecar.addr"),
    WA_SESSION_DB: join(iso, "state", "session.db"),
    WA_SIDECAR_BIN: "",
    WA_AUTOSTART: "1",
  }
  try {
    const before = fileTree(iso)
    const res = await runCli(["release-unknown-command"], env)
    assert.equal(res.code, 1)
    assert.match(res.stderr, /unknown command "release-unknown-command"/)
    assert.deepEqual(fileTree(iso), before, "unknown command must not create daemons, sockets, pid files, tokens, logs, or session DBs")
    for (const rel of [
      "state/wa",
      "state/wa/hub.pid",
      "state/wa/hub.log",
      "run/hub.addr",
      "run/sidecar.addr",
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

test("status: rich human output for a hub with health (error state)", async () => {
  await withHub({ health: "error" }, async (hub) => {
    const res = await runCli(["--text", "status"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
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
    const res = await runCli(["status", "--json"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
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
    await runCli(["status"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
    assert.deepEqual(
      hub.requests.map((r) => r.method),
      ["health", "status"],
    )
  })
})
