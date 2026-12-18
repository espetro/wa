// The states of a published endpoint.
//
// The names are the contract with the doctor and the CLI: "no endpoint file"
// and "endpoint published, nothing answering" are different problems and
// need different repairs.

import assert from "node:assert/strict"
import { createServer, type Server } from "node:net"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  describeEndpointState,
  endpointRepairCommand,
  probeEndpoint,
  readEndpointFile,
  writeHubAddr,
} from "../../src/hubaddr.ts"
import { HubClient } from "../../src/cli/hubclient.ts"

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "wa-endpoint-"))
}

/** A server that answers the handshake with the given line. */
function answerWith(line: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((sock) => {
      sock.once("data", () => {
        sock.write(line + "\n")
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resolve({ server, port })
    })
  })
}

test("no endpoint file is a state of its own", async () => {
  const dir = tmp()
  try {
    const path = join(dir, "hub.addr")
    const state = await probeEndpoint(path)
    assert.equal(state.kind, "missing")
    assert.equal(state.path, path)
    assert.match(describeEndpointState(state), /no endpoint published/)
    assert.equal(endpointRepairCommand(state), "wa daemon start")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an endpoint file that cannot be parsed is not a published endpoint", async () => {
  const dir = tmp()
  try {
    const path = join(dir, "hub.addr")
    writeFileSync(path, "this is not an endpoint\n")
    const state = await probeEndpoint(path)
    assert.equal(state.kind, "unreadable")
    assert.match(describeEndpointState(state), /cannot be read/)
    assert.match(endpointRepairCommand(state), /wa doctor/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an endpoint file that names a port where nothing answers is told apart", async () => {
  const dir = tmp()
  try {
    const path = join(dir, "hub.addr")
    // A port nobody listens on: the endpoint was published, nothing answers.
    const free = await answerWith("ok")
    const port = free.port
    await new Promise<void>((resolve) => free.server.close(() => resolve()))
    writeHubAddr(path, { host: "127.0.0.1", port, token: "t0ken" })
    const state = await probeEndpoint(path)
    assert.equal(state.kind, "published")
    assert.equal(state.addr?.port, port)
    assert.match(describeEndpointState(state), /nothing answering/)
    assert.equal(endpointRepairCommand(state), "wa daemon stop && wa daemon start")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an endpoint that refuses the token is told apart from one that answers", async () => {
  const dir = tmp()
  const denied = await answerWith("denied")
  const ok = await answerWith("ok")
  try {
    const deniedPath = join(dir, "denied.addr")
    writeHubAddr(deniedPath, { host: "127.0.0.1", port: denied.port, token: "t0ken" })
    const refused = await probeEndpoint(deniedPath)
    assert.equal(refused.kind, "refused")
    assert.match(describeEndpointState(refused), /token was refused/)

    const okPath = join(dir, "ok.addr")
    writeHubAddr(okPath, { host: "127.0.0.1", port: ok.port, token: "t0ken" })
    const alive = await probeEndpoint(okPath)
    assert.equal(alive.kind, "alive")
    assert.equal(endpointRepairCommand(alive), "")
  } finally {
    await new Promise<void>((resolve) => denied.server.close(() => resolve()))
    await new Promise<void>((resolve) => ok.server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the endpoint file states are told apart on disk", () => {
  const dir = tmp()
  try {
    const path = join(dir, "hub.addr")
    assert.equal(readEndpointFile(path).kind, "missing")
    writeHubAddr(path, { host: "127.0.0.1", port: 1234, token: "t0ken" })
    const published = readEndpointFile(path)
    assert.equal(published.kind, "published")
    assert.deepEqual(published.kind === "published" ? published.addr : null, {
      host: "127.0.0.1",
      port: 1234,
      token: "t0ken",
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a client names the path it looked at and the command that repairs it", async () => {
  const dir = tmp()
  try {
    const missing = join(dir, "hub.addr")
    const client = new HubClient({ socket: missing, token: "t0ken" })
    await assert.rejects(
      () => client.call("status"),
      (err: Error) => {
        assert.match(err.message, new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        assert.match(err.message, /wa daemon start/)
        return true
      },
    )
    client.close()

    // An endpoint that is published but dead says so, and it does not say
    // "no endpoint": the file is there.
    const dead = join(dir, "dead.addr")
    const free = await answerWith("ok")
    const port = free.port
    await new Promise<void>((resolve) => free.server.close(() => resolve()))
    writeHubAddr(dead, { host: "127.0.0.1", port, token: "t0ken" })
    const deadClient = new HubClient({ socket: dead, token: "t0ken", timeoutMs: 2000 })
    await assert.rejects(
      () => deadClient.call("status"),
      (err: Error) => {
        assert.match(err.message, /is not answering/)
        assert.match(err.message, /wa daemon stop && wa daemon start/)
        return true
      },
    )
    deadClient.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
