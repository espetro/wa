import assert from "node:assert/strict"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createTestApp } from "tui"
import { WaClient } from "./client.ts"
import { fixtureChats, fixtureDrafts } from "./fixtures.ts"
import { normalizeChats, normalizeStatus } from "./model.ts"
import { createChatApp } from "./view.ts"

const STATUS = { connected: true, send_allowed: true }

/** Raw daemon-shaped rows: snake_case, like the real `chats` result. */
const rawChats = fixtureChats.map((chat) => ({
  chat: chat.id,
  name: chat.name,
  group: chat.group,
  unread: chat.unread,
  mentioned: chat.mentioned,
  pinned: chat.pinned,
  archived: chat.archived,
  last_time: chat.lastTime,
  preview: chat.preview,
}))

/** A fake whatsapp-tui API socket speaking newline-delimited JSON. */
async function fakeDaemon(): Promise<{ server: Server; path: string; close: () => Promise<void> }> {
  const path = join(tmpdir(), `wa-spike-test-${process.pid}-${Date.now()}.sock`)
  const sockets = new Set<Socket>()
  const server = createServer((sock) => {
    sockets.add(sock)
    sock.on("close", () => sockets.delete(sock))
    let buf = ""
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      let nl = buf.indexOf("\n")
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        nl = buf.indexOf("\n")
        if (!line.trim()) {
          continue
        }
        const req = JSON.parse(line) as { id: number; method: string }
        const result = req.method === "status" ? STATUS : req.method === "chats" ? rawChats : null
        sock.write(JSON.stringify({ id: req.id, result }) + "\n")
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  return {
    server,
    path,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) {
          sock.destroy()
        }
        server.close(() => resolve())
      }),
  }
}

function makeChatApp(path: string, timeoutMs = 15000, onChange?: () => void) {
  const client = new WaClient(path, timeoutMs)
  const chatApp = createChatApp({
    drafts: fixtureDrafts,
    onChange,
    load: async () => {
      const [status, chats] = await Promise.all([
        client.call("status"),
        client.call("chats", { limit: 100 }),
      ])
      return { status: normalizeStatus(status), chats: normalizeChats(chats, fixtureDrafts) }
    },
  })
  return { client, chatApp }
}

test("chat list renders pinned, badges, preview and draft marker", async () => {
  const daemon = await fakeDaemon()
  try {
    let testApp!: ReturnType<typeof createTestApp>
    const { client, chatApp } = makeChatApp(daemon.path, 15000, () => testApp.frame.redraw())
    testApp = createTestApp({
      columns: 80,
      rows: 10,
      view: chatApp.view,
      keys: (key) => chatApp.keys(key, () => {}),
    })
    await chatApp.refresh()
    assert.equal(chatApp.state.phase, "ready")

    assert.deepEqual(testApp.screen(), [
      "wa  connected  4 chats",
      "*@ [3] Ada Example  sounds good, see you then",
      "~ Weekend Hikers  photo",
      "[12] Bo Sample  can you send the file?",
      "Cy Demo  thanks!",
      "",
      "",
      "",
      "",
      "j/k move · g/G ends · r reload · q quit",
    ])

    // The pinned marker is styled with the theme's primary role.
    const pinCell = testApp.cell(0, 1)
    assert.equal(pinCell.text, "*")

    testApp.press("down")
    // The draft marker sits at the start of the second chat's row.
    assert.equal(testApp.cell(0, 2).text, "~")
    testApp.press("q")
    client.close()
  } finally {
    await daemon.close()
  }
})

test("socket client round-trips NDJSON", async () => {
  const daemon = await fakeDaemon()
  try {
    const client = new WaClient(daemon.path)
    const status = await client.call("status")
    assert.deepEqual(status, STATUS)
    const chats = (await client.call("chats", { limit: 5 })) as unknown[]
    assert.equal(chats.length, 4)
    client.close()
  } finally {
    await daemon.close()
  }
})
