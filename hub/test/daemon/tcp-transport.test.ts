// The loopback TCP transport: the endpoint file, the handshake and the
// "two daemons never share an endpoint" property.
//
// The transport is platform independent, so these run everywhere.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { TcpTransport, type Conn } from "../../src/daemon/transport.ts"
import { HubClient, TcpClient } from "../../src/cli/hubclient.ts"
import { parseHubAddr, readHubAddr } from "../../src/hubaddr.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-tcp-"))
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

test("the address file holds the port and the token", () => {
  const parsed = parseHubAddr("host=127.0.0.1\nport=5123\ntoken=abc\n")
  assert.deepEqual(parsed, { host: "127.0.0.1", port: 5123, token: "abc" })
  assert.equal(parseHubAddr("port=0\ntoken=abc\n"), null)
  assert.equal(parseHubAddr("port=5123\n"), null)
  assert.equal(parseHubAddr("nonsense"), null)
})

test("the TCP transport publishes its endpoint and speaks NDJSON", async () => {
  const dir = tmp()
  const addrFile = join(dir, "hub.addr")
  const transport = new TcpTransport({ token: "t0ken" })
  const lines: string[] = []
  transport.onConnection((conn: Conn) => {
    conn.onLine((line) => lines.push(line))
  })
  try {
    await transport.listen(addrFile)
    const addr = readHubAddr(addrFile)
    assert.ok(addr, "the daemon published an address")
    assert.equal(addr.port > 0, true)
    assert.equal(addr.token, "t0ken")
    const text = readFileSync(addrFile, "utf8")
    assert.match(text, /port=\d+/)
    assert.match(text, /token=t0ken/)

    const client = new TcpClient({ addr })
    const sock = await client.connect()
    sock.write(JSON.stringify({ id: 1, method: "status" }) + "\n")
    await wait(150)
    // The handshake opened the connection; the NDJSON framing follows it.
    assert.deepEqual(lines, ['{"id":1,"method":"status"}'])
    client.close()
  } finally {
    await transport.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the TCP transport refuses a connection without the token", async () => {
  const dir = tmp()
  const addrFile = join(dir, "hub.addr")
  const lines: string[] = []
  const refusals: string[] = []
  const transport = new TcpTransport({ token: "t0ken", log: (line) => refusals.push(line) })
  transport.onConnection((conn: Conn) => {
    conn.onLine((line) => lines.push(line))
  })
  try {
    await transport.listen(addrFile)
    const addr = readHubAddr(addrFile)
    assert.ok(addr)
    // A wrong token never opens the connection.
    const client = new TcpClient({ addr: { ...addr, token: "wrong" } })
    await assert.rejects(() => client.connect(), /token was refused/)
    await wait(150)
    assert.deepEqual(lines, [], "a refused connection may not speak the protocol")
    // The refusal is logged: the token is the access control of the endpoint.
    assert.equal(refusals.length > 0, true, "the refusal was not logged")
    assert.match(refusals.join("\n"), /refused a connection/)
    client.close()
  } finally {
    await transport.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the endpoint file is private to the user", async () => {
  const dir = tmp()
  const addrFile = join(dir, "hub.addr")
  const transport = new TcpTransport({ token: "t0ken" })
  try {
    await transport.listen(addrFile)
    // The file holds the token, so nobody else may read it.
    assert.equal(statSync(addrFile).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
  } finally {
    await transport.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("two daemons never share an endpoint", async () => {
  const dir = tmp()
  const addrFile = join(dir, "hub.addr")
  const first = new TcpTransport({ token: "one" })
  try {
    await first.listen(addrFile)
    const second = new TcpTransport({ token: "two" })
    await assert.rejects(() => second.listen(addrFile), /already in use/)
    // The running daemon keeps its endpoint.
    const addr = readHubAddr(addrFile)
    assert.equal(addr?.token, "one")
  } finally {
    await first.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the client reaches a hub over the published endpoint", async () => {
  const dir = tmp()
  const addrFile = join(dir, "hub.addr")
  const transport = new TcpTransport({ token: "t0ken" })
  let closed = false
  transport.onConnection((conn: Conn) => {
    conn.onLine((line) => {
      const req = JSON.parse(line) as { id?: number }
      conn.send(JSON.stringify({ id: req.id ?? null, result: { connected: false } }))
    })
    conn.onClose(() => {
      closed = true
    })
  })
  try {
    await transport.listen(addrFile)
    const addr = readHubAddr(addrFile)
    assert.ok(addr)
    const client = new HubClient({ addr, token: "client-token" })
    // The client presents the transport token, then speaks NDJSON.
    const res = (await client.call("status")) as { connected: boolean }
    assert.deepEqual(res, { connected: false })
    // Closing the client releases the socket: the process must be able to
    // exit, and the hub must see the connection go.
    client.close()
    for (let i = 0; i < 50 && !closed; i++) await wait(20)
    assert.equal(closed, true, "the hub saw the client close the connection")
  } finally {
    await transport.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a stopped daemon leaves no address behind and frees the endpoint", async () => {
  const dir = tmp()
  const addrFile = join(dir, "hub.addr")
  const first = new TcpTransport({ token: "one" })
  await first.listen(addrFile)
  await first.close()
  assert.equal(readHubAddr(addrFile), null)

  const second = new TcpTransport({ token: "two" })
  try {
    await second.listen(addrFile)
    const addr = readHubAddr(addrFile)
    assert.equal(addr?.token, "two")
  } finally {
    await second.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
