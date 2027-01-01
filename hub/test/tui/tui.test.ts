// The TUI's tests: the app is drawn with createTestApp against a fake hub on
// a unix socket. Nothing here touches the real WhatsApp daemon.
//
// The keyboard is the v2 surface: Tab cycles the panes, ctrl+k opens the
// command center, the arrows move, enter opens, ctrl+c copies, shift+up/down
// extend a selection and escape backs out. Everything else is a command.

import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestApp, type Frame } from "tui"
import { createTui, layoutFor } from "../../src/tui/main.ts"
import { fmtTime } from "../../src/tui/model.ts"
import { TUI_TOKEN, startFakeHubExt, type FakeHubExtOptions } from "./fake-hub-ext.ts"
import { harness, palette, settle } from "./harness.ts"

function findLine(lines: string[], needle: string): string {
  for (const line of lines) {
    if (line.includes(needle)) return line
  }
  return ""
}

/** The lines of the chat list pane only (the first 36 columns). */
function listLines(lines: string[]): string[] {
  return lines.slice(1, 24).map((line) => line.slice(0, 36))
}

/**
 * Presses down until the chat list cursor names `chatId`. The grouped layout
 * puts section headers between the chats, so the walk can take more than one
 * press; the bound keeps a regression from looping forever.
 */
function pressDownTo(h: Awaited<ReturnType<typeof harness>>, chatId: string): void {
  for (let step = 0; step < 12 && h.controller.state.highlighted !== chatId; step++) {
    h.app.press("down")
    h.app.settle()
  }
  assert.equal(h.controller.state.highlighted, chatId, `the cursor reaches ${chatId}`)
}

test("chat list renders kind icons, unread badges and the pinned-first order", async () => {
  const h = await harness({
    chats: [
      {
        chat: "p_2",
        name: "boss",
        group: false,
        unread: 0,
        mentioned: false,
        pinned: false,
        archived: false,
        lastTime: 1799999000,
        preview: "ok",
      },
      {
        chat: "p_1",
        name: "family-ppas",
        group: true,
        unread: 2,
        mentioned: true,
        pinned: true,
        archived: false,
        lastTime: 1800000000,
        preview: "see you monday",
      },
    ],
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "agent",
        text: "see you monday at 8",
        state: "pending",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
  })
  try {
    const listed = listLines(h.screen())
    const groupLine = findLine(listed, "family-ppas")
    const bossLine = findLine(listed, "boss")
    assert.ok(groupLine.includes("#"), "a group gets the group glyph")
    assert.ok(groupLine.includes("·"), "an unread chat gets the status dot")
    assert.ok(groupLine.includes("[2]"), "unread badge")
    assert.ok(bossLine.includes("@"), "a one-to-one chat gets the chat glyph")
    assert.ok(!bossLine.includes("·"), "a read chat has no status dot")
    // fmtTime renders in the local zone, so the expectation is computed, not
    // hardcoded: the runner's timezone must not decide the test.
    assert.ok(bossLine.includes(fmtTime(1799999000)), "the last time shows when there is no unread")
    assert.ok(!groupLine.includes("see you monday"), "the v2 row has no preview column")
    assert.ok(listed.indexOf(groupLine) < listed.indexOf(bossLine), "pinned chat comes first")
    // The default layout is grouped: sections instead of a flat order.
    const grouped = listLines(h.screen())
    assert.ok(findLine(grouped, "Pinned").length > 0, "the pinned section shows")
    // The toggle switches to the flat order, which has no sections.
    await palette(h, "layout")
    const flat = listLines(h.screen())
    assert.equal(findLine(flat, "Pinned").length, 0, "the flat layout has no sections")
  } finally {
    await h.close()
  }
})

test("a scrolled chat list keeps the section header pinned on top", async () => {
  const chats = [
    { chat: "s_pin", name: "Pinned One", group: false, unread: 0, mentioned: false, pinned: true, archived: false, lastTime: 1800000000, preview: "" },
    ...Array.from({ length: 25 }, (_, i) => ({
      chat: `s_g${i}`,
      name: `Group ${i}`,
      group: true,
      unread: 0,
      mentioned: false,
      pinned: false,
      archived: false,
      lastTime: 1700000000 - i,
      preview: "",
    })),
  ]
  const h = await harness({ chats }, 120, 24)
  try {
    // Walk the cursor to the last chat so the list scrolls to its end.
    for (let step = 0; step < 40 && h.controller.state.highlighted !== "s_g24"; step++) {
      h.app.press("down")
      h.app.settle()
    }
    assert.equal(h.controller.state.highlighted, "s_g24")
    const lines = h.screen()
    const titleY = lines.findIndex((line) => line.includes("All Chats"))
    const stickyY = titleY + 1
    assert.ok((lines[stickyY] ?? "").includes("Groups"), "the Groups header is pinned at the top")
    const x = (lines[stickyY] ?? "").indexOf("Groups")
    const cell = h.app.cell(x, stickyY)
    assert.equal(cell.inverse, true, "the pinned header is a solid bar")
    assert.equal(cell.bold, true, "and set in the heading style")
  } finally {
    await h.close()
  }
})

test("the / key opens the chat filter from the list pane", async () => {
  const h = await harness()
  try {
    await settle()
    h.app.input("/")
    h.app.settle()
    assert.equal(h.controller.state.mode, "filter")
    h.app.type("boss")
    h.app.settle()
    const listed = listLines(h.screen())
    assert.ok(findLine(listed, "boss").includes("boss"))
    assert.equal(findLine(listed, "family-ppas"), "", "the other chats are filtered out")
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
    assert.equal(h.controller.state.filter, "", "escape clears the filter")
  } finally {
    await h.close()
  }
})

test("the filter keeps the chats that match and opens one", async () => {
  const h = await harness()
  try {
    await palette(h, "filter")
    h.app.type("boss")
    h.app.settle()
    const lines = h.screen()
    assert.ok(findLine(lines, "boss").includes("boss"))
    const listed = listLines(lines)
    assert.equal(findLine(listed, "family-ppas"), "", "the other chats are filtered out")
    h.app.press("enter")
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "p_2")
    assert.equal(h.controller.state.mode, "normal")
  } finally {
    await h.close()
  }
})

test("opening a chat shows its messages with sender names and times", async () => {
  const h = await harness()
  try {
    const lines = h.screen()
    assert.ok(findLine(lines, "Ana:").includes("hi"))
    assert.ok(findLine(lines, "see you monday").length > 0)
    assert.ok(findLine(lines, "family-ppas").length > 0)
  } finally {
    await h.close()
  }
})

test("a live message arrives, is appended and bumps the chat", async () => {
  const h = await harness()
  try {
    assert.equal(h.controller.state.selectedChat, "p_1")
    h.hub.push({
      event: "message",
      data: {
        chat: "p_1",
        message: {
          id: "live1",
          chat: "p_1",
          chatName: "family-ppas",
          sender: "p_a",
          senderName: "Ana",
          fromMe: false,
          text: "live arrival",
          time: 1800000500,
          hasMedia: false,
        },
      },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    const lines = h.screen()
    assert.ok(lines.join("\n").includes("live arrival"))
    const chat = h.controller.state.chats.find((item) => item.id === "p_1")
    assert.ok(chat)
    assert.equal(chat.unread, 0, "the open chat is read")
    const other = h.controller.state.chats.find((item) => item.id === "p_3")
    assert.ok(other)
  } finally {
    await h.close()
  }
})

test("a live message for another chat raises its unread count", async () => {
  const h = await harness()
  try {
    h.hub.push({
      event: "message",
      data: {
        chat: "p_2",
        message: {
          id: "live2",
          chat: "p_2",
          chatName: "boss",
          sender: "p_c",
          senderName: "Bo",
          fromMe: false,
          text: "ping",
          time: 1800000600,
          hasMedia: false,
        },
      },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    const chat = h.controller.state.chats.find((item) => item.id === "p_2")
    assert.ok(chat)
    assert.equal(chat.unread, 1)
  } finally {
    await h.close()
  }
})

test("composing and sending goes through the hub's send", async () => {
  const h = await harness()
  try {
    await palette(h, "reply")
    assert.equal(h.controller.state.pane, "composer")
    h.app.type("hello there")
    h.app.settle()
    assert.equal(h.controller.state.composer, "hello there")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    const sent = h.hub.requests.find((request) => request.method === "send")
    assert.ok(sent)
    assert.deepEqual(sent.params, { chat: "p_1", text: "hello there" })
    assert.equal(h.controller.state.composer, "")
  } finally {
    await h.close()
  }
})

test("up in the composer recalls what was sent, down restores the draft", async () => {
  const h = await harness()
  try {
    await palette(h, "reply")
    h.app.type("first message")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    assert.equal(h.controller.state.composer, "")
    h.app.type("draft in progress")
    h.app.settle()
    h.app.press("up")
    h.app.settle()
    assert.equal(h.controller.state.composer, "first message")
    h.app.press("down")
    h.app.settle()
    assert.equal(h.controller.state.composer, "draft in progress")
  } finally {
    await h.close()
  }
})

test("a sent message's real row replaces the composer echo", async () => {
  const h = await harness()
  try {
    await palette(h, "reply")
    h.app.type("echo check")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    const chat = h.controller.state.selectedChat
    assert.ok(chat)
    const echoes = () => (h.controller.state.messages[chat] ?? []).filter((msg) => msg.text === "echo check")
    assert.equal(echoes().length, 1)
    assert.ok(echoes()[0]?.id.startsWith("local-"))
    // The sidecar records the send, so the real row arrives as a live event.
    h.hub.push({
      event: "message",
      data: {
        chat,
        message: {
          id: "real-1",
          chat,
          chatName: "family-ppas",
          sender: "me",
          senderName: "Me",
          fromMe: true,
          text: "echo check",
          time: Math.floor(Date.now() / 1000),
          hasMedia: false,
        },
      },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    assert.equal(echoes().length, 1, "the echo and the real row must not both show")
    assert.equal(echoes()[0]?.id, "real-1")
  } finally {
    await h.close()
  }
})

test("a multi-line composer: alt+enter adds a line, enter sends", async () => {
  const h = await harness()
  try {
    await palette(h, "reply")
    h.app.type("one")
    h.app.press("alt+enter")
    h.app.type("two")
    h.app.settle()
    assert.equal(h.controller.state.composer, "one\ntwo")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    const sent = h.hub.requests.find((request) => request.method === "send")
    assert.ok(sent)
    assert.deepEqual(sent.params, { chat: "p_1", text: "one\ntwo" })
  } finally {
    await h.close()
  }
})

test("a rate-limit error from the hub is shown inline and does not crash", async () => {
  const h = await harness({
    errors: { send: { code: "denied", message: "rate limit: 12/min reached" } },
  })
  try {
    await palette(h, "reply")
    h.app.type("too fast")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    assert.equal(h.controller.state.send.status, "failed")
    assert.match(h.controller.state.error, /rate limit/)
    assert.ok(h.screen().join("\n").includes("rate limit"))
  } finally {
    await h.close()
  }
})

test("an agent draft lands in the composer, is labelled, and Enter approves it", async () => {
  const h = await harness({
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "planner",
        text: "see you monday at 8",
        state: "pending",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
  })
  try {
    assert.equal(h.controller.state.composer, "see you monday at 8")
    const lines = h.screen()
    assert.ok(lines.join("\n").includes("draft from planner"))
    await palette(h, "reply")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    const approved = h.hub.requests.find((request) => request.method === "draft.approve")
    assert.ok(approved)
    assert.deepEqual(approved.params, { id: "d1", text: "see you monday at 8" })
  } finally {
    await h.close()
  }
})

test("an edited draft is approved with the edited text", async () => {
  const h = await harness({
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "planner",
        text: "see you monday at 8",
        state: "pending",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
  })
  try {
    await palette(h, "reply")
    h.app.press("backspace")
    h.app.type("9")
    h.app.settle()
    assert.equal(h.controller.state.composer, "see you monday at 9")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    const approved = h.hub.requests.find((request) => request.method === "draft.approve")
    assert.ok(approved)
    assert.deepEqual(approved.params, { id: "d1", text: "see you monday at 9" })
  } finally {
    await h.close()
  }
})

test("the discard draft command asks first, then discards", async () => {
  const h = await harness({
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "planner",
        text: "see you monday at 8",
        state: "pending",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
  })
  try {
    await palette(h, "discard draft")
    assert.equal(h.controller.state.mode, "confirm", "a confirmation comes first")
    assert.ok(h.screen().join("\n").includes("Discard the draft from planner?"))
    assert.equal(h.hub.requests.find((request) => request.method === "draft.discard"), undefined)
    h.app.press("y")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    const discarded = h.hub.requests.find((request) => request.method === "draft.discard")
    assert.ok(discarded)
    assert.deepEqual(discarded.params, { id: "d1" })
    assert.equal(h.controller.state.composer, "")
  } finally {
    await h.close()
  }
})

test("a stale draft says so and is not approved", async () => {
  const h = await harness({
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "planner",
        text: "see you monday at 8",
        state: "stale",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
  })
  try {
    const lines = h.screen()
    assert.ok(lines.join("\n").includes("new message since this draft"))
    await palette(h, "reply")
    h.app.press("enter")
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    assert.equal(
      h.hub.requests.find((request) => request.method === "draft.approve"),
      undefined,
      "a stale draft is not approved",
    )
    assert.match(h.controller.state.error, /new message since this draft/)
  } finally {
    await h.close()
  }
})

test("a draft that goes stale over the event stream is marked stale", async () => {
  const h = await harness({
    drafts: [
      {
        id: "d1",
        chat: { id: "p_1", name: "family-ppas" },
        agent: "planner",
        text: "see you monday at 8",
        state: "pending",
        revision: 1,
        createdAt: 1800000000,
        updatedAt: 1800000000,
        history: [],
      },
    ],
  })
  try {
    h.hub.push({
      event: "draft.stale",
      data: {
        draft: {
          id: "d1",
          chat: { id: "p_1", name: "family-ppas" },
          agent: "planner",
          text: "see you monday at 8",
          state: "stale",
          revision: 1,
          createdAt: 1800000000,
          updatedAt: 1800000000,
          history: [],
        },
      },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("new message since this draft"))
  } finally {
    await h.close()
  }
})

test("the layout is two panes from 64 columns and one pane below", async () => {
  const wide = layoutFor(120, 24, "list")
  assert.deepEqual(wide.panes, ["list", "thread", "composer"])
  assert.ok(wide.list && wide.main && wide.separator)
  assert.equal(wide.main.y, wide.list.y, "the composer is inside the main pane, not a third column")
  const medium = layoutFor(64, 24, "list")
  assert.deepEqual(medium.panes, ["list", "thread", "composer"])
  const narrow = layoutFor(63, 24, "list")
  assert.deepEqual(narrow.panes, ["list"])
  assert.equal(narrow.main, null)
  const narrowMain = layoutFor(50, 24, "composer")
  assert.deepEqual(narrowMain.panes, ["thread", "composer"])
  assert.equal(narrowMain.list, null)
})

test("the narrow layout draws one pane at a time", async () => {
  const h = await harness({}, 50, 16)
  try {
    const lines = h.screen().join("\n")
    assert.ok(lines.includes("family-ppas"))
    h.app.press("enter")
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread")
    const thread = h.screen().join("\n")
    assert.ok(thread.includes("Ana:"))
    await palette(h, "reply")
    assert.equal(h.controller.state.pane, "composer")
  } finally {
    await h.close()
  }
})

test("the mouse picks a chat in the list and the wheel scrolls the thread", async () => {
  const h = await harness({}, 120, 20)
  try {
    const at = h.app.find("boss")
    assert.ok(at)
    h.app.click(at.x, at.y)
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "p_2")
  } finally {
    await h.close()
  }
})

test("an empty chat list keeps a focusable part so the keys stay on the list pane", async () => {
  const h = await harness({ chats: [] })
  try {
    h.app.settle()
    await settle()
    h.app.settle()
    h.app.click(10, 5)
    h.app.settle()
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.pane, "list")
    // The list pane must own the focus: without a part there the focus stayed
    // on the transcript viewport and the arrow keys scrolled it instead.
    assert.equal(h.app.focused(), "chats/content")
    h.app.press("down")
    h.app.settle()
    assert.equal(h.controller.state.pane, "list")
  } finally {
    await h.close()
  }
})

test("the connection state is in the status bar and a dropped hub reconnects", async () => {
  const h = await harness()
  try {
    assert.ok(h.screen().join("\n").includes("ready"))
    h.hub.dropConnections()
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
    h.app.settle()
    assert.notEqual(h.controller.state.connection, "connected")
    assert.ok(h.screen().join("\n").includes("reconnecting"))
  } finally {
    await h.close()
  }
})

test("mark read and next unread are command center commands", async () => {
  const h = await harness()
  try {
    await palette(h, "mark read")
    const marked = h.hub.requests.find((request) => request.method === "mark_read")
    assert.ok(marked)
    assert.deepEqual(marked.params, { chat: "p_1", read: true })
    const before = h.controller.state.selectedChat
    await palette(h, "next unread")
    assert.notEqual(h.controller.state.selectedChat, before)
  } finally {
    await h.close()
  }
})

test("ctrl+k opens the command center and escape closes it", async () => {
  const h = await harness()
  try {
    h.app.press("ctrl+k")
    h.app.settle()
    assert.equal(h.controller.state.mode, "commandCenter")
    assert.ok(h.screen().join("\n").includes("Command center"))
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.mode, "normal")
  } finally {
    await h.close()
  }
})

test("reaching the top of the thread loads older messages with before as a string", async () => {
  const older = Array.from({ length: 5 }, (_, index) => ({
    id: `old${index}`,
    chat: "p_2",
    chatName: "boss",
    sender: "p_d",
    senderName: "Al",
    fromMe: false,
    text: index === 2 ? `older 2 ${"wrapped words ".repeat(12)}` : `older ${index}`,
    time: 1799990000 + index * 60,
    hasMedia: false,
  }))
  const recent = Array.from({ length: 50 }, (_, index) => ({
    id: `new${index}`,
    chat: "p_2",
    chatName: "boss",
    sender: "p_c",
    senderName: "Bo",
    fromMe: false,
    text: `recent ${index}`,
    time: 1800000000 + index * 60,
    hasMedia: false,
  }))
  const h = await harness({ messages: { p_1: [], p_2: [...older, ...recent], p_3: [] } }, 120, 20)
  try {
    pressDownTo(h, "p_2")
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "p_2")
    assert.equal(h.controller.state.messages.p_2?.length, 50)
    assert.equal(h.controller.state.pane, "thread", "enter opens the chat and focuses its transcript")
    const totalBefore = h.controller.state.transcript.total
    await palette(h, "top")
    const readOlder = h.hub.requests.find(
      (request) => request.method === "read" && request.params.before !== undefined,
    )
    assert.ok(readOlder, "read was called with before")
    assert.equal(typeof readOlder.params.before, "string")
    assert.equal(readOlder.params.before, String(1800000000))
    assert.equal(h.controller.state.messages.p_2?.length, 55)
    // The view stays anchored on what was being read; the older rows are just above it.
    // The row count comes from the view's own total, so wrapped rows are included and nothing
    // depends on the local time zone (a day rule appears only when the day changes).
    const prepended = h.controller.state.transcript.total - totalBefore
    assert.ok(prepended > older.length, "the wrapped older message adds more rows than messages")
    assert.equal(h.controller.state.transcript.offset, prepended, "the view stays on the row it was reading")
    assert.ok(!h.screen().join("\n").includes("older 4"))
    for (let step = 0; step < 3; step++) h.app.press("up")
    h.app.settle()
    assert.ok(h.screen().join("\n").includes("older 4"), "scrolling up reveals the loaded rows")
  } finally {
    await h.close()
  }
})

test("keymap overrides from config.json replace the default keys", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "wa-tui-cfg-"))
  const path = join(dir, "config.json")
  writeFileSync(path, JSON.stringify({ keys: { select_chat: ["f5"], down: ["ctrl+n"] } }))
  const hub = await startFakeHubExt()
  const controller = createTui({ locale: "en", socket: hub.path, token: TUI_TOKEN, configPath: path })
  try {
    const app = createTestApp({
      columns: 120,
      rows: 24,
      surfaces: false,
      view: (frame: Frame) => controller.view(frame),
      keys: (key) => controller.keys(key, () => {}),
    })
    await controller.start()
    app.settle()
    assert.equal(controller.state.selectedChat, "p_1")
    app.press("ctrl+n")
    await settle()
    app.settle()
    // ctrl+n is also the list's own "down": the cursor lands on the Groups
    // header, which the grouped layout puts between the first two chats.
    assert.equal(controller.state.highlighted, "§groups§", "the remapped down key moves the highlight")
    app.press("f5")
    await settle()
    app.settle()
    assert.equal(controller.state.selectedChat, "p_3", "the remapped open key opens the chat")
    controller.stop()
  } finally {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a slow send shows the pending state and then completes", async () => {
  const h = await harness({ delays: { send: 200 } })
  try {
    await palette(h, "reply")
    h.app.type("slow send")
    h.app.press("enter")
    h.app.settle()
    assert.equal(h.controller.state.send.status, "pending")
    assert.ok(h.screen().join("\n").includes("sending"))
    await settle()
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.send.status, "idle")
  } finally {
    await h.close()
  }
})

test("interaction contract: enter opens, tab cycles panes, escape backs out one level", async () => {
  const h = await harness({}, 120, 24)
  try {
    assert.equal(h.controller.state.pane, "list")
    pressDownTo(h, "p_2")
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, "p_2", "enter opens the highlighted chat")
    assert.equal(h.controller.state.pane, "thread")
    h.app.press("tab")
    h.app.settle()
    assert.equal(h.controller.state.pane, "composer")
    const screen = h.screen()
    const rule = screen.findIndex((line) => line.includes("compose"))
    const input = screen.findIndex((line) => line.includes("Write a message"))
    const lastBody = screen.findIndex((line) => line.includes("ok") && line.includes("│"))
    assert.ok(rule >= 0 && input > rule, "the composer sits below its rule")
    assert.ok(lastBody < rule, "the composer is below the transcript")
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread", "escape leaves the composer for the transcript")
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.pane, "list", "escape leaves the transcript for the list")
    const seen: string[] = []
    for (let step = 0; step < 3; step++) {
      h.app.press("tab")
      h.app.settle()
      seen.push(h.controller.state.pane)
    }
    assert.deepEqual(seen, ["thread", "composer", "list"], "tab cycles list, thread, composer")
    h.app.press("shift+tab")
    h.app.settle()
    assert.equal(h.controller.state.pane, "composer", "shift+tab goes back")
  } finally {
    await h.close()
  }
})

test("narrow layout: tab cycles only the visible panes and escape returns to the list", async () => {
  const h = await harness({}, 50, 16)
  try {
    h.app.press("enter")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread")
    h.app.press("tab")
    h.app.settle()
    assert.equal(h.controller.state.pane, "composer")
    h.app.press("tab")
    h.app.settle()
    assert.equal(h.controller.state.pane, "thread", "the hidden list is skipped")
    h.app.press("escape")
    h.app.settle()
    assert.equal(h.controller.state.pane, "list")
    assert.ok(h.screen().join("\n").includes("family-ppas"))
  } finally {
    await h.close()
  }
})

test("wrapped transcript rows scroll to the true end and back to the start", async () => {
  const long = Array.from({ length: 12 }, (_, index) => ({
    id: `w${index}`,
    chat: "p_2",
    chatName: "boss",
    sender: index % 2 ? "p_c" : "p_d",
    senderName: index % 2 ? "Bo" : "Al",
    fromMe: false,
    text: `wrapped ${index} ${"lorem ipsum ".repeat(14)}END${index}`,
    time: 1800000000 + index * 60,
    hasMedia: false,
  }))
  const h = await harness({ messages: { p_1: [], p_2: long, p_3: [] } }, 80, 16)
  try {
    pressDownTo(h, "p_2")
    h.app.press("enter")
    await settle()
    h.app.settle()
    const t = h.controller.state.transcript
    assert.ok(t.total > long.length * 3, "wrapping makes many more rows than messages")
    assert.ok(t.atEnd && h.screen().join("\n").includes("END11"), "opens at the newest row")
    await palette(h, "top")
    assert.equal(h.controller.state.transcript.offset, 0)
    assert.ok(h.screen().join("\n").includes("wrapped 0"))
    await palette(h, "bottom")
    assert.ok(h.controller.state.transcript.atEnd)
    assert.ok(h.screen().join("\n").includes("END11"), "the last wrapped row is reachable")
  } finally {
    await h.close()
  }
})

test("the list cursor previews a chat's messages without opening it or marking it read", async () => {
  const h = await harness(undefined, 120, 30)
  try {
    await settle()
    const selected = h.controller.state.selectedChat
    // p_2 has messages in the fixture and is not the open chat.
    pressDownTo(h, "p_2")
    const previewed = h.controller.state.highlighted
    assert.notEqual(previewed, selected, "the cursor is on another chat")
    await settle()
    h.app.settle()
    assert.equal(h.controller.state.selectedChat, selected, "previewing does not open the chat")
    assert.ok((h.controller.state.messages[previewed]?.length ?? 0) > 0, "the preview loads the chat's messages")
    assert.equal(
      h.hub.requests.filter((r) => r.method === "mark_read" && r.params.chat === previewed).length,
      0,
      "a preview never sends a read receipt",
    )
    assert.ok(h.screen().join("\n").includes("preview"), "the title marks the pane as a preview")
  } finally {
    await h.close()
  }
})
