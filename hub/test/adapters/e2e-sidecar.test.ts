import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { WaSidecar } from "../../src/adapters/wa-sidecar.ts"
import { HubClient } from "../../src/cli/hubclient.ts"
import { Daemon } from "../../src/daemon/daemon.ts"
import { TcpTransport } from "../../src/daemon/transport.ts"

const ROOT = resolve(import.meta.dirname, "../../..")
const MAIN = resolve(ROOT, "hub/src/cli/main.ts")

function runCli(args: string[], env: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string }> {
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

test("fixture-only end-to-end: real Go sidecar + hub daemon + CLI on synthetic data", async (t) => {
  const go = spawnSync("go", ["version"], { encoding: "utf8" })
  if (go.status !== 0) {
    t.skip("go toolchain not installed")
    return
  }
  const dir = mkdtempSync(join(tmpdir(), "wa-e2e-"))
  const stateDir = join(dir, "state")
  const runtimeDir = join(dir, "run")
  const sidecarBin = join(dir, "wa-sidecar")
  const sidecarAddr = join(runtimeDir, "sidecar.addr")
  const hubAddr = join(runtimeDir, "hub.addr")
  const sessionDb = join(stateDir, "session.db")
  const env = {
    XDG_STATE_HOME: stateDir,
    XDG_RUNTIME_DIR: runtimeDir,
    XDG_CONFIG_HOME: join(dir, "cfg"),
    WA_HUB_ADDR: hubAddr,
    WA_SIDECAR_ADDR: sidecarAddr,
    WA_SESSION_DB: sessionDb,
    WA_SIDECAR_ALLOW_SEND: "0",
    WA_AUTOSTART: "0",
  }

  let sidecar: ReturnType<typeof spawn> | null = null
  let daemon: Daemon | null = null
  try {
    const build = spawnSync("go", ["build", "-o", sidecarBin, "./cmd/wa-sidecar"], {
      cwd: join(ROOT, "sidecar"),
      encoding: "utf8",
    })
    assert.equal(build.status, 0, build.stderr)
    chmodSync(sidecarBin, 0o755)

    // Seed synthetic conversations/messages without any WhatsApp network.
    sidecar = spawn(sidecarBin, ["serve", "--addr-file", sidecarAddr, "--session-db", sessionDb], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const deadline = Date.now() + 5000
    while (!existsSync(sidecarAddr) && Date.now() < deadline) await sleep(50)
    assert.ok(existsSync(sidecarAddr), "the sidecar published no endpoint file")

    // Seed the metadata DB through the sidecar's own schema using a second
    // short-lived sidecar process after stopping the first (SQLite is single-writer).
    sidecar.kill("SIGTERM")
    await new Promise((r) => sidecar?.once("exit", r))
    sidecar = null

    const seed = spawnSync("sqlite3", [
      `${sessionDb}_meta.db`,
      `INSERT INTO conversations (jid, name, last_msg_time, preview, unread, is_pinned, is_archived, mentioned)
       VALUES ('15550001111@s.whatsapp.net', 'Fixture Ana', 1700000100, 'hello world', 1, 0, 0, 0);
       INSERT INTO messages (id, chat_id, contact_id, contact_name, contact_short, timestamp, from_me, forwarded, text)
       VALUES ('m1', '15550001111@s.whatsapp.net', '15550001111@s.whatsapp.net', 'Fixture Ana', 'Fixture Ana', 1700000100, 0, 0, 'hello world');`,
    ], { encoding: "utf8" })
    assert.equal(seed.status, 0, seed.stderr)

    sidecar = spawn(sidecarBin, ["serve", "--addr-file", sidecarAddr, "--session-db", sessionDb], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    await sleep(150)

    daemon = await Daemon.create({
      transport: new TcpTransport(),
      endpoint: hubAddr,
      network: async () => new WaSidecar({ path: sidecarAddr }),
      stateDir,
    })
    await daemon.listen()
    const token = readFileSync(join(stateDir, "human.token"), "utf8").trim()

    const chats = await runCli(["chats"], { ...env, WA_TOKEN: token })
    assert.equal(chats.code, 0, chats.stderr)
    const parsedChats = JSON.parse(chats.stdout.trim().split("\n")[0] ?? "null") as { name: string } | null
    assert.deepEqual(parsedChats, {
      archived: false,
      chat: "15550001111@s.whatsapp.net",
      communityJid: "",
      group: false,
      lastTime: 1700000100,
      mentioned: false,
      name: "Fixture Ana",
      pinned: false,
      preview: "hello world",
      unread: 1,
    })

    const read = await runCli(["read", "15550001111@s.whatsapp.net"], { ...env, WA_TOKEN: token })
    assert.equal(read.code, 0, read.stderr)
    const parsedRead = JSON.parse(read.stdout.trim().split("\n")[0] ?? "null") as { text: string } | null
    assert.equal(parsedRead?.text, "hello world")

    const search = await runCli(["search", "hello"], { ...env, WA_TOKEN: token })
    assert.equal(search.code, 0, search.stderr)
    assert.equal(JSON.parse(search.stdout.trim().split("\n")[0] ?? "null")?.text, "hello world")

    // The sidecar runs with sending disabled, but the hub now uses mode config
    // (default r). A read-only surface queues the message instead of sending it.
    // The CLI send command returns success (code 0) and the message is queued;
    // a later rw surface (the TUI) can send it from the queue.
    const send = await runCli(["send", "15550001111@s.whatsapp.net", "nope"], { ...env, WA_TOKEN: token })
    assert.equal(send.code, 0, send.stderr)

    const client = new HubClient({ socket: hubAddr, token })
    const st = (await client.call("status")) as { connected: boolean; send_allowed: boolean }
    assert.equal(st.connected, false)
    assert.equal(st.send_allowed, false)
    client.close()
  } finally {
    if (daemon) await daemon.close()
    if (sidecar) {
      sidecar.kill("SIGTERM")
      await Promise.race([new Promise((r) => sidecar?.once("exit", r)), sleep(2000)])
    }
    rmSync(dir, { recursive: true, force: true })
  }
})
