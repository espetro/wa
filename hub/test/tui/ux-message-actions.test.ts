// Message and chat actions: R replies, D deletes for me or for everyone behind a
// confirmation, the command center pins chats and asks WhatsApp for messages.

import assert from "node:assert/strict"
import { test } from "node:test"
import type { FakeMessage } from "./fake-hub-ext.ts"
import { harness, settle, type Harness } from "./harness.ts"

const UP = "\x1b[A"
const SHIFT_UP = "\x1b[1;2A"

async function openFirst(h: Harness): Promise<void> {
  h.app.press("enter")
  await settle()
  h.app.settle()
}

/** Runs a command-center command: ctrl+k, type the query, enter. */
async function palette(h: Harness, query: string): Promise<void> {
  h.app.press("ctrl+k")
  h.app.settle()
  h.app.type(query)
  h.app.settle()
  h.app.press("enter")
  await settle()
  h.app.settle()
}

function request(h: Harness, method: string) {
  return h.hub.requests.filter((entry) => entry.method === method)
}

/** p_1 with timestamps near now, so the delete-for-everyone window stays open. */
function freshMessages(): Record<string, FakeMessage[]> {
  const now = Math.floor(Date.now() / 1000)
  return {
    p_1: [
      { id: "m1", chat: "p_1", chatName: "family-ppas", sender: "p_a", senderName: "Ana", fromMe: false, text: "hi", time: now - 60, hasMedia: false },
      { id: "m2", chat: "p_1", chatName: "family-ppas", sender: "p_b", senderName: "Me", fromMe: true, text: "see you monday", time: now - 30, hasMedia: false },
    ],
    p_2: [],
    p_3: [],
  }
}

test("R replies to the message under the cursor and the send carries replyTo", async () => {
  const h = await harness()
  try {
    await openFirst(h)
    assert.equal(h.controller.state.pane, "thread")
    h.app.input(UP) // cursor onto Ana's "hi"
    h.app.settle()
    assert.equal(h.controller.state.select.cursor, "m1")
    h.app.press("R")
    h.app.settle()
    assert.equal(h.controller.state.pane, "composer")
    assert.equal(h.controller.state.reply?.messageId, "m1")
    assert.ok(h.screen().join("\n").includes("replying to Ana: hi"), "the quote line shows above the composer")
    h.app.type("on my way")
    h.app.settle()
    h.app.press("enter")
    await settle()
    h.app.settle()
    const sent = request(h, "send").at(-1)
    assert.ok(sent)
    assert.deepEqual(sent.params, { chat: "p_1", text: "on my way", replyTo: "m1" })
    assert.equal(h.controller.state.reply, null, "a sent reply clears the target")
    assert.equal(h.controller.state.composer, "")
  } finally {
    await h.close()
  }
})

test("escape in the composer cancels the reply before leaving the pane", async () => {
  const h = await harness()
  try {
    await openFirst(h)
    h.app.input(UP)
    h.app.settle()
    h.app.press("R")
    h.app.settle()
    assert.ok(h.controller.state.reply)
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.reply, null)
    assert.equal(h.controller.state.pane, "composer", "the first escape only cancels the reply")
    assert.ok(h.screen().join("\n").includes("reply cancelled"))
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread")
  } finally {
    await h.close()
  }
})

test("D asks first, then deletes the message for me", async () => {
  const h = await harness({ messages: freshMessages() })
  try {
    await openFirst(h)
    assert.equal(h.controller.state.select.cursor, "m2")
    h.app.press("D")
    h.app.settle()
    assert.equal(h.controller.state.mode, "delete")
    const dialog = h.screen().join("\n")
    assert.ok(dialog.includes("Delete message?"))
    assert.ok(dialog.includes("Delete for me"))
    assert.ok(dialog.includes("Delete for everyone"))
    h.app.press("enter")
    await settle()
    h.app.settle()
    const del = request(h, "delete_messages").at(-1)
    assert.ok(del)
    assert.deepEqual(del.params, { chat: "p_1", ids: ["m2"], mode: "me" })
    const list = h.controller.state.messages.p_1 ?? []
    assert.deepEqual(list.map((msg) => msg.id), ["m1"])
    assert.ok(h.screen().join("\n").includes("1 message deleted for me"))
    assert.equal(h.hub.messages.p_1?.some((msg) => msg.id === "m2"), false)
  } finally {
    await h.close()
  }
})

test("delete for everyone stays disabled for a message the user did not send", async () => {
  const h = await harness({ messages: freshMessages() })
  try {
    await openFirst(h)
    h.app.input(UP) // Ana's message
    h.app.settle()
    h.app.press("D")
    h.app.settle()
    const dialog = h.screen().join("\n")
    assert.ok(dialog.includes("only your recent messages can be deleted for everyone"))
    h.app.press("down") // cannot reach the disabled option
    h.app.settle()
    h.app.press("enter")
    await settle()
    h.app.settle()
    const del = request(h, "delete_messages").at(-1)
    assert.ok(del)
    assert.equal(del.params.mode, "me")
    assert.deepEqual(del.params.ids, ["m1"])
  } finally {
    await h.close()
  }
})

test("delete for everyone revokes the message into a tombstone", async () => {
  const h = await harness({ messages: freshMessages() })
  try {
    await openFirst(h)
    h.app.press("D")
    h.app.settle()
    h.app.press("down")
    h.app.settle()
    h.app.press("enter")
    await settle()
    h.app.settle()
    const del = request(h, "delete_messages").at(-1)
    assert.ok(del)
    assert.equal(del.params.mode, "everyone")
    const row = (h.controller.state.messages.p_1 ?? []).find((msg) => msg.id === "m2")
    assert.equal(row?.revoked, true)
    assert.equal(h.hub.messages.p_1?.find((msg) => msg.id === "m2")?.revoked, true)
    assert.ok(h.screen().join("\n").includes("message deleted"), "the transcript shows the tombstone")
    assert.ok(h.screen().join("\n").includes("1 message deleted for everyone"))
  } finally {
    await h.close()
  }
})

test("a selection deletes every chosen message for me at once", async () => {
  const h = await harness({ messages: freshMessages() })
  try {
    await openFirst(h)
    h.app.input(SHIFT_UP) // cursor on m2 extends the range up over m1
    h.app.settle()
    assert.equal(h.controller.state.select.count, 2)
    h.app.press("D")
    h.app.settle()
    assert.equal(h.controller.state.mode, "delete")
    assert.ok(h.screen().join("\n").includes("2 messages to delete?"))
    h.app.press("enter")
    await settle()
    h.app.settle()
    const del = request(h, "delete_messages").at(-1)
    assert.ok(del)
    assert.equal(del.params.mode, "me")
    assert.deepEqual(del.params.ids, ["m1", "m2"])
    assert.deepEqual(h.controller.state.messages.p_1, [])
    assert.ok(h.screen().join("\n").includes("2 messages deleted for me"))
  } finally {
    await h.close()
  }
})

/** Presses down until the chat list cursor names the chat id. */
function pressDownTo(h: Harness, value: string): void {
  for (let step = 0; step < 20 && h.controller.state.highlighted !== value; step++) {
    h.app.press("down")
    h.app.settle()
  }
  assert.equal(h.controller.state.highlighted, value, `the cursor reaches ${value}`)
}

test("the command center pins and unpins the highlighted chat", async () => {
  const h = await harness()
  try {
    pressDownTo(h, "p_2")
    await palette(h, "pin chat")
    const pin = request(h, "pin_chat").at(-1)
    assert.ok(pin)
    assert.deepEqual(pin.params, { chat: "p_2", pinned: true })
    assert.equal(h.controller.state.chats.find((chat) => chat.id === "p_2")?.pinned, true)
    assert.ok(h.screen().join("\n").includes("chat pinned"))
    await palette(h, "unpin chat")
    const unpin = request(h, "pin_chat").at(-1)
    assert.ok(unpin)
    assert.deepEqual(unpin.params, { chat: "p_2", pinned: false })
    assert.equal(h.controller.state.chats.find((chat) => chat.id === "p_2")?.pinned, false)
    assert.ok(h.screen().join("\n").includes("chat unpinned"))
  } finally {
    await h.close()
  }
})

test("the command center asks WhatsApp for recent and older messages", async () => {
  const h = await harness()
  try {
    await palette(h, "refresh messages")
    const refresh = request(h, "refresh").at(-1)
    assert.ok(refresh)
    assert.deepEqual(refresh.params, { wait: false })
    assert.ok(h.screen().join("\n").includes("refresh requested"))
    await palette(h, "backfill")
    const backfill = request(h, "backfill").at(-1)
    assert.ok(backfill)
    assert.equal(backfill.params.chat, "p_1")
    assert.equal(backfill.params.wait, false)
    assert.ok(h.screen().join("\n").includes("backfill requested"))
  } finally {
    await h.close()
  }
})

test("a messages_deleted event updates the open transcript live", async () => {
  const h = await harness()
  try {
    await openFirst(h)
    // The hub applies the deletion before it emits, so the fake store mirrors it:
    // the TUI's follow-up poll reads the same truth the event announced.
    const stored = h.hub.messages.p_1 ?? []
    h.hub.messages.p_1 = stored.map((msg) => (msg.id === "m2" ? { ...msg, revoked: true } : msg))
    h.hub.push({
      event: "messages_deleted",
      data: { chat: "p_1", ids: ["m2"], mode: "everyone" },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
    h.app.settle()
    const row = (h.controller.state.messages.p_1 ?? []).find((msg) => msg.id === "m2")
    assert.equal(row?.revoked, true)
    h.hub.messages.p_1 = (h.hub.messages.p_1 ?? []).filter((msg) => msg.id !== "m1")
    h.hub.push({
      event: "messages_deleted",
      data: { chat: "p_1", ids: ["m1"], mode: "me" },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
    h.app.settle()
    assert.deepEqual((h.controller.state.messages.p_1 ?? []).map((msg) => msg.id), ["m2"], "delete-for-me removes the row; the revoked one stays")
  } finally {
    await h.close()
  }
})
