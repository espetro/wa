// The outbox: a client that may not send can still queue a message, and the
// queue survives a restart.

import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { QueueDenied, QueueStore, queuePath, type QueueEvent } from "../src/queue.ts"

function rig(now = () => 1_000) {
  const dir = mkdtempSync(join(tmpdir(), "wa-queue-"))
  const path = queuePath(dir)
  const events: QueueEvent[] = []
  const store = new QueueStore({ path, now, emit: (e) => events.push(e) })
  return { dir, path, events, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const CHAT = { id: "15550001111@s.whatsapp.net", name: "Fixture Ana" }

test("a queued message is pending and carries its text", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    assert.equal(item.id, "q1")
    assert.equal(item.state, "queued")
    assert.equal(item.text, "hello")
    assert.equal(item.chat.id, CHAT.id)
    assert.equal(r.store.pending().length, 1)
  } finally {
    r.cleanup()
  }
})

test("an empty message is refused", () => {
  const r = rig()
  try {
    assert.throws(() => r.store.put({ chat: CHAT, text: "  ", author: "human" }), QueueDenied)
  } finally {
    r.cleanup()
  }
})

test("the queue is written to disk before the event goes out", () => {
  const r = rig()
  try {
    r.store.put({ chat: CHAT, text: "hello", author: "human" })
    const file = JSON.parse(readFileSync(r.path, "utf8")) as { items: { id: string }[] }
    assert.equal(file.items.length, 1)
    assert.equal(file.items[0]?.id, "q1")
    assert.equal(r.events[0]?.type, "queue.put")
  } finally {
    r.cleanup()
  }
})

test("the queue survives a restart", () => {
  const r = rig()
  try {
    r.store.put({ chat: CHAT, text: "hello", author: "human" })
    const reopened = new QueueStore({ path: r.path, now: () => 2_000 })
    const pending = reopened.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.text, "hello")
    // The ids keep going up, so a restarted hub cannot reuse an id.
    assert.equal(reopened.put({ chat: CHAT, text: "second", author: "human" }).id, "q2")
  } finally {
    r.cleanup()
  }
})

test("a scheduled message is not due before its time", () => {
  const r = rig(() => 1_000)
  try {
    const item = r.store.put({ chat: CHAT, text: "later", author: "human", sendAfter: 5_000 })
    assert.equal(item.sendAfter, 5_000)
    assert.equal(r.store.due(1_000).length, 0)
    assert.equal(r.store.due(5_000).length, 1)
  } finally {
    r.cleanup()
  }
})

test("a message with no time is due at once", () => {
  const r = rig(() => 1_000)
  try {
    r.store.put({ chat: CHAT, text: "now", author: "human" })
    assert.equal(r.store.due(1_000).length, 1)
  } finally {
    r.cleanup()
  }
})

test("claiming a message moves it to sending and counts the attempt", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    const claimed = r.store.claim(item.id)
    assert.equal(claimed.state, "sending")
    assert.equal(claimed.attempts, 1)
  } finally {
    r.cleanup()
  }
})

test("a claimed message is not due again", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    r.store.claim(item.id)
    assert.equal(r.store.due().length, 0)
  } finally {
    r.cleanup()
  }
})

test("a failed message can be claimed again", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    r.store.claim(item.id)
    const failed = r.store.failed(item.id, "network is read-only")
    assert.equal(failed.state, "failed")
    assert.equal(failed.error, "network is read-only")
    const again = r.store.claim(item.id)
    assert.equal(again.attempts, 2)
  } finally {
    r.cleanup()
  }
})

test("a sent message leaves the pending list", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    r.store.claim(item.id)
    r.store.sent(item.id)
    assert.equal(r.store.pending().length, 0)
    assert.equal(r.store.all().length, 1)
  } finally {
    r.cleanup()
  }
})

test("a cancelled message leaves the pending list", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    r.store.cancel(item.id)
    assert.equal(r.store.pending().length, 0)
  } finally {
    r.cleanup()
  }
})

test("an unknown id is refused", () => {
  const r = rig()
  try {
    assert.throws(() => r.store.claim("q99"), QueueDenied)
  } finally {
    r.cleanup()
  }
})

test("a malformed queue file reads as an empty queue", () => {
  const r = rig()
  try {
    r.store.put({ chat: CHAT, text: "hello", author: "human" })
    writeFileSync(r.path, "{ not json")
    const reopened = new QueueStore({ path: r.path, now: () => 2_000 })
    assert.equal(reopened.pending().length, 0)
  } finally {
    r.cleanup()
  }
})

test("a message without a label lands in the default label", () => {
  const r = rig()
  try {
    const item = r.store.put({ chat: CHAT, text: "hello", author: "human" })
    assert.equal(item.label, "default")
    assert.deepEqual(r.store.labels(), ["default"])
  } finally {
    r.cleanup()
  }
})

test("labels keep the queues apart", () => {
  const r = rig()
  try {
    r.store.put({ chat: CHAT, text: "one", author: "human", label: "work" })
    r.store.put({ chat: CHAT, text: "two", author: "human", label: "personal" })
    r.store.put({ chat: CHAT, text: "three", author: "human" })
    assert.deepEqual(r.store.labels(), ["default", "personal", "work"])
    assert.equal(r.store.pending("work").length, 1)
    assert.equal(r.store.pending("personal").length, 1)
    assert.equal(r.store.pending().length, 3)
  } finally {
    r.cleanup()
  }
})

test("a scheduled message must be at least ten minutes out", () => {
  const r = rig(() => 1_000)
  try {
    assert.throws(
      () => r.store.put({ chat: CHAT, text: "too soon", author: "human", sendAfter: 1_000 + 60 }),
      /at least 10 minutes/,
    )
  } finally {
    r.cleanup()
  }
})

test("a scheduled message can be at most fourteen days out", () => {
  const r = rig(() => 1_000)
  try {
    assert.throws(
      () => r.store.put({ chat: CHAT, text: "too late", author: "human", sendAfter: 1_000 + 15 * 86400 }),
      /at most 14 days/,
    )
  } finally {
    r.cleanup()
  }
})

test("a scheduled message inside the window is accepted", () => {
  const r = rig(() => 1_000)
  try {
    const item = r.store.put({ chat: CHAT, text: "later", author: "human", sendAfter: 1_000 + 3600 })
    assert.equal(item.sendAfter, 4_600)
  } finally {
    r.cleanup()
  }
})

test("a chat holds at most thirty scheduled messages", () => {
  const r = rig(() => 1_000)
  try {
    for (let i = 0; i < 30; i++) {
      r.store.put({ chat: CHAT, text: `m${i}`, author: "human", sendAfter: 1_000 + 3600 + i * 60 })
    }
    assert.throws(
      () => r.store.put({ chat: CHAT, text: "one too many", author: "human", sendAfter: 1_000 + 7200 }),
      /already has 30 scheduled messages/,
    )
  } finally {
    r.cleanup()
  }
})

test("the scheduled cap is per chat", () => {
  const r = rig(() => 1_000)
  try {
    for (let i = 0; i < 30; i++) {
      r.store.put({ chat: CHAT, text: `m${i}`, author: "human", sendAfter: 1_000 + 3600 + i * 60 })
    }
    const other = { id: "15550002222@s.whatsapp.net", name: "Fixture Bo" }
    const item = r.store.put({ chat: other, text: "fine", author: "human", sendAfter: 1_000 + 3600 })
    assert.equal(item.chat.id, other.id)
  } finally {
    r.cleanup()
  }
})
