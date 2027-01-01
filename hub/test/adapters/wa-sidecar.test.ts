import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WaSidecar } from "../../src/adapters/wa-sidecar.ts"
import type { NetEvent } from "../../src/ports.ts"
import { netHealthFor, sidecarWire } from "../health-fixtures.ts"
import { FakeSidecar } from "./fake-sidecar.ts"

// All fixtures are fake names and bodies; nothing here touches the real daemon.

const wireChat = {
  chat: "120363000000000001@g.us",
  name: "Fake Group",
  group: true,
  unread: 2,
  mentioned: true,
  pinned: false,
  archived: true,
  last_time: 1_700_000_000,
  preview: "fake preview",
}

const wireMsg = {
  id: "3EB0FAKE001",
  chat: "120363000000000001@g.us",
  chat_name: "Fake Group",
  sender: "15550001111@s.whatsapp.net",
  sender_name: "Fake Person",
  from_me: false,
  time: 1_700_000_100,
  text: "fake body",
  media: "image",
  reply_to: "3EB0FAKE000",
}

interface Ctx {
  dir: string
  fake: FakeSidecar
  adapter: WaSidecar
}

async function setup(configure?: (fake: FakeSidecar) => void): Promise<Ctx> {
  const dir = mkdtempSync(join(tmpdir(), "wa-sidecar-test-"))
  const fake = new FakeSidecar(dir)
  configure?.(fake)
  await fake.start()
  const adapter = new WaSidecar({
    path: fake.path,
    timeoutMs: 300,
    reconnectBaseMs: 10,
    reconnectMaxMs: 50,
  })
  return { dir, fake, adapter }
}

async function teardown(ctx: Ctx) {
  await ctx.adapter.close()
  await ctx.fake.stop()
  rmSync(ctx.dir, { force: true, recursive: true })
}

function withCtx(
  fn: (ctx: Ctx) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const ctx = await setup()
    try {
      await fn(ctx)
    } finally {
      await teardown(ctx)
    }
  }
}

function next(
  it: AsyncIterator<NetEvent>,
  ms = 3000,
): Promise<NetEvent> {
  return Promise.race([
    it.next().then((r) => {
      if (r.done) {
        throw new Error("event stream ended")
      }
      return r.value
    }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timed out waiting for event")), ms),
    ),
  ])
}

test(
  "status maps connected and send_allowed to capabilities",
  withCtx(async ({ fake, adapter }) => {
    fake.on("status", () => ({ connected: true, send_allowed: true }))
    const s = await adapter.status()
    assert.deepEqual(s, {
      connected: true,
      capabilities: { send: true, reply: true, markRead: true },
      loggedOut: false,
    })
    assert.equal("schedule" in s.capabilities, false)
  }),
)

test(
  "status read-only session: send/reply false, markRead true",
  withCtx(async ({ fake, adapter }) => {
    fake.on("status", () => ({ connected: false, send_allowed: false }))
    const s = await adapter.status()
    assert.equal(s.connected, false)
    assert.deepEqual(s.capabilities, {
      send: false,
      reply: false,
      markRead: true,
    })
    assert.equal(s.loggedOut, false)
    assert.equal("schedule" in s.capabilities, false)
  }),
)

test(
  "status propagates logged_out from the sidecar",
  withCtx(async ({ fake, adapter }) => {
    fake.on("status", () => ({ connected: false, send_allowed: false, logged_out: true }))
    const s = await adapter.status()
    assert.equal(s.connected, false)
    assert.equal(s.capabilities.send, false)
    assert.equal(s.loggedOut, true)
  }),
)

test(
  "chats maps snake_case to ChatSummary and forwards limit",
  withCtx(async ({ fake, adapter }) => {
    fake.on("chats", (params) => {
      assert.equal(params.limit, 5)
      return [wireChat]
    })
    const chats = await adapter.chats({ limit: 5 })
    assert.deepEqual(chats, [
      {
        chat: wireChat.chat,
        name: wireChat.name,
        group: true,
        unread: 2,
        mentioned: true,
        pinned: false,
        archived: true,
        lastTime: 1_700_000_000,
        preview: "fake preview",
        communityJid: "",
      },
    ])
  }),
)

test(
  "messages maps fields, before becomes unix seconds",
  withCtx(async ({ fake, adapter }) => {
    fake.on("messages", (params) => {
      assert.equal(params.chat, wireMsg.chat)
      assert.equal(params.limit, 10)
      assert.equal(params.before, 1_699_999_999)
      return [wireMsg, { ...wireMsg, id: "3EB0FAKE002", media: undefined, reply_to: undefined, sender_name: "" }]
    })
    const msgs = await adapter.messages(wireMsg.chat, {
      limit: 10,
      before: "1699999999",
    })
    assert.equal(msgs.length, 2)
    assert.deepEqual(msgs[0], {
      id: "3EB0FAKE001",
      chat: wireMsg.chat,
      chatName: "Fake Group",
      sender: "15550001111@s.whatsapp.net",
      senderName: "Fake Person",
      fromMe: false,
      text: "fake body",
      time: 1_700_000_100,
      hasMedia: true,
      replyTo: "3EB0FAKE000",
    })
    assert.equal(msgs[1].hasMedia, false)
    assert.equal(msgs[1].senderName, undefined)
    assert.equal(msgs[1].replyTo, undefined)
  }),
)

test(
  "search forwards query/chat/limit and maps results",
  withCtx(async ({ fake, adapter }) => {
    fake.on("search", (params) => {
      assert.equal(params.query, "fake")
      assert.equal(params.chat, "120363000000000001@g.us")
      assert.equal(params.limit, 3)
      return [wireMsg]
    })
    const msgs = await adapter.search("fake", {
      chat: "120363000000000001@g.us",
      limit: 3,
    })
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].id, "3EB0FAKE001")
  }),
)

test(
  "send uses send, reply uses reply with reply_to",
  withCtx(async ({ fake, adapter }) => {
    fake.on("send", () => "sent")
    fake.on("reply", () => "sent")
    await adapter.send("120363000000000001@g.us", "fake text")
    await adapter.send("120363000000000001@g.us", "fake reply", {
      replyTo: "3EB0FAKE000",
    })
    const sends = fake.calls("send")
    const replies = fake.calls("reply")
    assert.equal(sends.length, 1)
    assert.deepEqual(sends[0].params, {
      chat: "120363000000000001@g.us",
      text: "fake text",
    })
    assert.equal(replies.length, 1)
    assert.deepEqual(replies[0].params, {
      chat: "120363000000000001@g.us",
      text: "fake reply",
      reply_to: "3EB0FAKE000",
    })
  }),
)

test(
  "markRead maps true to mark_read and false to mark_unread",
  withCtx(async ({ fake, adapter }) => {
    fake.on("mark_read", () => "ok")
    fake.on("mark_unread", () => "ok")
    await adapter.markRead("120363000000000001@g.us", true)
    await adapter.markRead("120363000000000001@g.us", false)
    assert.equal(fake.calls("mark_read").length, 1)
    assert.equal(fake.calls("mark_unread").length, 1)
    assert.deepEqual(fake.calls("mark_read")[0].params, {
      chat: "120363000000000001@g.us",
    })
  }),
)

test(
  "sync calls the sidecar's sync method",
  withCtx(async ({ fake, adapter }) => {
    fake.on("sync", () => ({ synced: true, failed: [] }))
    const out = (await adapter.sync()) as { synced?: boolean }
    assert.equal(out.synced, true)
    assert.equal(fake.calls("sync").length, 1)
  }),
)

test(
  "pin, delete, refresh and backfill map to the sidecar methods",
  withCtx(async ({ fake, adapter }) => {
    fake.on("pin_chat", () => "ok")
    fake.on("delete_for_me", () => ({ deleted: ["m1"], failed: [] }))
    fake.on("delete_for_everyone", () => ({ deleted: ["m2"], failed: [] }))
    fake.on("refresh", () => ({ state: "requested" }))
    fake.on("backfill", () => ({ state: "requested" }))

    await adapter.pinChat!("120363000000000001@g.us", true)
    await adapter.deleteMessages!("120363000000000001@g.us", ["m1"], "me")
    await adapter.deleteMessages!("120363000000000001@g.us", ["m2"], "everyone")
    await adapter.refresh!({ chats: 5, messagesPerChat: 20, wait: false })
    await adapter.backfill!("120363000000000001@g.us", { count: 50, wait: false })

    assert.deepEqual(fake.calls("pin_chat")[0].params, {
      chat: "120363000000000001@g.us",
      pinned: true,
    })
    assert.deepEqual(fake.calls("delete_for_me")[0].params, {
      chat: "120363000000000001@g.us",
      ids: ["m1"],
    })
    assert.deepEqual(fake.calls("delete_for_everyone")[0].params, {
      chat: "120363000000000001@g.us",
      ids: ["m2"],
    })
    assert.deepEqual(fake.calls("refresh")[0].params, {
      wait: false,
      chats: 5,
      messages_per_chat: 20,
    })
    assert.deepEqual(fake.calls("backfill")[0].params, {
      chat: "120363000000000001@g.us",
      wait: false,
      count: 50,
    })
  }),
)

test(
  "error envelope rejects the call",
  withCtx(async ({ fake, adapter }) => {
    fake.on("chats", () => {
      throw new Error("fake failure")
    })
    await assert.rejects(adapter.chats(), /fake failure/)
  }),
)

test(
  "requests time out",
  withCtx(async ({ fake, adapter }) => {
    fake.on("status", () => new Promise(() => {}))
    await assert.rejects(adapter.status(), /timeout calling status/)
  }),
)

test(
  "events subscribes and maps message/mention/reaction",
  withCtx(async ({ fake, adapter }) => {
    fake.on("subscribe", () => "subscribed")
    const it = adapter.events()[Symbol.asyncIterator]()
    try {
      const conn = await next(it)
      assert.deepEqual(conn, { type: "connection", connected: true })

      const sub = fake.calls("subscribe")
      assert.equal(sub.length, 1)
      assert.deepEqual(sub[0].params.events, ["message", "mention", "reaction", "chats", "messages_deleted"])

      fake.emit({ event: "message", message: wireMsg })
      const msg = await next(it)
      assert.equal(msg.type, "message")
      if (msg.type === "message") {
        assert.equal(msg.message.id, "3EB0FAKE001")
        assert.equal(msg.message.chatName, "Fake Group")
      }

      fake.emit({ event: "mention", message: { ...wireMsg, id: "3EB0FAKE003" } })
      const men = await next(it)
      assert.equal(men.type, "mention")

      fake.emit({
        event: "reaction",
        reaction: {
          chat: wireMsg.chat,
          message_id: "3EB0FAKE001",
          emoji: "👍",
          sender: "15550002222@s.whatsapp.net",
          from_me: false,
        },
      })
      const rx = await next(it)
      assert.deepEqual(rx, {
        type: "reaction",
        chat: wireMsg.chat,
        messageId: "3EB0FAKE001",
        emoji: "👍",
        from: "15550002222@s.whatsapp.net",
      })

      // Own reaction: empty sender, from_me -> "me".
      fake.emit({
        event: "reaction",
        reaction: { chat: wireMsg.chat, message_id: "x", emoji: "", sender: "", from_me: true },
      })
      const own = await next(it)
      assert.equal(own.type, "reaction")
      if (own.type === "reaction") {
        assert.equal(own.from, "me")
      }

      // A chats event means the list may have moved; it maps through as-is.
      fake.emit({ event: "chats" })
      const chatsEv = await next(it)
      assert.deepEqual(chatsEv, { type: "chats" })

      // A deletion event carries the chat, the ids and the mode.
      fake.emit({ event: "messages_deleted", messages: { chat: wireMsg.chat, ids: ["3EB0FAKE001"], mode: "everyone" } })
      const del = await next(it)
      assert.deepEqual(del, { type: "messages_deleted", chat: wireMsg.chat, ids: ["3EB0FAKE001"], mode: "everyone" })

      // Unknown event kinds are dropped.
      fake.emit({ event: "reminder", reminder: { chat: wireMsg.chat, text: "fake" } })
      fake.emit({ event: "message", message: { ...wireMsg, id: "3EB0FAKE004" } })
      const after = await next(it)
      assert.equal(after.type, "message")
      if (after.type === "message") {
        assert.equal(after.message.id, "3EB0FAKE004")
      }
    } finally {
      await it.return?.()
    }
  }),
)

test(
  "events reconnects with backoff and emits connection events",
  withCtx(async ({ fake, adapter }) => {
    fake.on("subscribe", () => "subscribed")
    const it = adapter.events()[Symbol.asyncIterator]()
    try {
      const first = await next(it)
      assert.deepEqual(first, { type: "connection", connected: true })

      fake.drop()
      const down = await next(it)
      assert.deepEqual(down, { type: "connection", connected: false })

      const up = await next(it)
      assert.deepEqual(up, { type: "connection", connected: true })
      assert.equal(fake.calls("subscribe").length, 2)

      // Stream still works after the reconnect.
      fake.emit({ event: "message", message: wireMsg })
      const msg = await next(it)
      assert.equal(msg.type, "message")
    } finally {
      await it.return?.()
    }
  }),
)

test(
  "requests survive a sidecar drop (new connection per call batch)",
  withCtx(async ({ fake, adapter }) => {
    fake.on("status", () => ({ connected: true, send_allowed: false }))
    await adapter.status()
    fake.drop()
    // Let the client observe the close before the next call.
    await new Promise((r) => setTimeout(r, 20))
    const s = await adapter.status()
    assert.equal(s.connected, true)
  }),
)

test(
  "close ends the event stream",
  withCtx(async ({ fake, adapter }) => {
    fake.on("subscribe", () => "subscribed")
    const it = adapter.events()[Symbol.asyncIterator]()
    const first = await next(it)
    assert.equal(first.type, "connection")
    await adapter.close()
    const r = await it.next()
    assert.equal(r.done, true)
  }),
)

test(
  "health parses the sidecar's structured health",
  withCtx(async ({ fake, adapter }) => {
    fake.on("health", () => sidecarWire(netHealthFor("syncing")))
    const h = await adapter.health()
    assert.equal(h.state, "syncing")
    assert.equal(h.source, "sidecar")
    assert.equal(h.sync.historyProgress, 40)
  }),
)

test(
  "health falls back to status against a sidecar without it",
  withCtx(async ({ fake, adapter }) => {
    fake.on("health", () => new Error('unknown method "health" (see docs/API.md)'))
    fake.on("status", () => ({ connected: true, send_allowed: false }))
    const h = await adapter.health()
    assert.equal(h.state, "ready")
    assert.equal(h.source, "status-fallback")
    assert.deepEqual(h.warnings, ["sidecar_lacks_health"])
  }),
)
