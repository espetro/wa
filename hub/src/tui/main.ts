// `wa tui`: a three-pane chat client over the hub socket.
//
// Layout:
//   >= 100 cols: chat list | thread | composer
//   60..99 cols: chat list | thread (composer below the thread)
//   < 60 cols:   one pane (list, thread, or composer)
//
// The controller is created with createTui(opts) and drawn with createTestApp
// in tests, or run in the terminal with runTui(opts).

import { runApp, type AppOptions, type Frame, type Key } from "tui"
import { HubConnection, type ConnectionState, describeError } from "./connection.ts"
import { type ActionId, ACTIONS, buildKeymap, loadKeyConfig } from "./keymap.ts"
import {
  type ChatView,
  type DraftView,
  type MessageView,
  bool,
  dayKey,
  filterChats,
  fmtDay,
  fmtTime,
  normalizeChat,
  normalizeDraft,
  normalizeMessage,
  num,
  rows,
  sortChats,
  str,
} from "./model.ts"
import { buildTheme, noColorRequested, shadeOf, shadeOfColorFgBg } from "./theme.ts"
import {
  drawComposer,
  drawHelpOverlay,
  drawListPane,
  drawStatusBar,
  drawThreadPane,
  drawWhichKey,
  inside,
  threadRows,
} from "./view.ts"

export interface RunTuiOptions {
  socket?: string
  token?: string
  profile?: string
  /** Path to config.json with `{"keys": {...}}`; defaults to $XDG_CONFIG_HOME/wa/config.json. */
  configPath?: string
  /** Reconnect backoff in ms (default 500, doubling to 10s). */
  backoffMs?: number
  maxBackoffMs?: number
  timeoutMs?: number
  /** Test seam: called instead of runApp when set. */
  run?: (options: AppOptions) => void
}

export type Pane = "list" | "thread" | "composer"
export type Mode = "normal" | "insert" | "filter" | "help"

export interface SendState {
  status: "idle" | "pending" | "queued" | "failed"
  text: string
  queuedAt: number
  error: string
}

export interface TuiState {
  mode: Mode
  pane: Pane
  chats: ChatView[]
  drafts: DraftView[]
  selectedChat: string
  listCursor: number
  listScroll: number
  filter: string
  messages: Record<string, MessageView[]>
  threadScroll: number
  loadingOlder: boolean
  hasMore: Record<string, boolean>
  composer: string
  composerCursor: number
  send: SendState
  connection: ConnectionState
  connectionDetail: string
  hubConnected: boolean
  canSend: boolean
  error: string
  notice: string
  now: number
}

export interface TuiController {
  state: TuiState
  view: (frame: Frame) => void
  keys: (key: Key, quit: () => void) => boolean
  start: () => Promise<void>
  stop: () => void
  refresh: () => Promise<void>
  openChat: (chatId: string) => Promise<void>
  loadOlder: () => Promise<void>
  sendCurrent: () => Promise<void>
  approveDraft: () => Promise<void>
  discardDraft: () => Promise<void>
  markRead: () => Promise<void>
  nextUnread: () => void
  selectChat: (chatId: string) => void
}

export interface Layout {
  columns: number
  rows: number
  panes: Pane[]
  list: { x: number; y: number; columns: number; rows: number } | null
  thread: { x: number; y: number; columns: number; rows: number } | null
  composer: { x: number; y: number; columns: number; rows: number } | null
  status: { x: number; y: number; columns: number; rows: number }
  hints: { x: number; y: number; columns: number; rows: number }
}

const LIST_MIN = 24
const LIST_MAX = 36
const COMPOSER_MIN_ROWS = 3
const COMPOSER_MAX_ROWS = 6
const PAGE_STEP = 10

export function layoutFor(columns: number, rowsCount: number, pane: Pane): Layout {
  const status = { x: 0, y: 0, columns, rows: 1 }
  const hints = { x: 0, y: Math.max(0, rowsCount - 1), columns, rows: 1 }
  const bodyRows = Math.max(0, rowsCount - 2)
  const bodyY = 1
  const listWidth = Math.max(LIST_MIN, Math.min(LIST_MAX, Math.floor(columns * 0.3)))

  if (columns >= 100) {
    const composerWidth = Math.max(28, Math.min(44, Math.floor(columns * 0.28)))
    const threadWidth = Math.max(0, columns - listWidth - composerWidth - 2)
    return {
      columns,
      rows: rowsCount,
      panes: ["list", "thread", "composer"],
      list: { x: 0, y: bodyY, columns: listWidth, rows: bodyRows },
      thread: { x: listWidth + 1, y: bodyY, columns: threadWidth, rows: bodyRows },
      composer: { x: listWidth + threadWidth + 2, y: bodyY, columns: composerWidth, rows: bodyRows },
      status,
      hints,
    }
  }
  if (columns >= 60) {
    const composerRows = Math.max(COMPOSER_MIN_ROWS, Math.min(COMPOSER_MAX_ROWS, Math.floor(bodyRows * 0.28)))
    const threadRows = Math.max(0, bodyRows - composerRows - 1)
    return {
      columns,
      rows: rowsCount,
      panes: ["list", "thread"],
      list: { x: 0, y: bodyY, columns: listWidth, rows: bodyRows },
      thread: { x: listWidth + 1, y: bodyY, columns: Math.max(0, columns - listWidth - 1), rows: threadRows },
      composer: { x: listWidth + 1, y: bodyY + threadRows + 1, columns: Math.max(0, columns - listWidth - 1), rows: composerRows },
      status,
      hints,
    }
  }
  const single: Pane = pane === "composer" ? "composer" : pane === "thread" ? "thread" : "list"
  return {
    columns,
    rows: rowsCount,
    panes: [single],
    list: single === "list" ? { x: 0, y: bodyY, columns, rows: bodyRows } : null,
    thread: single === "thread" ? { x: 0, y: bodyY, columns, rows: bodyRows } : null,
    composer: single === "composer" ? { x: 0, y: bodyY, columns, rows: bodyRows } : null,
    status,
    hints,
  }
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value))
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

export function createTui(opts: RunTuiOptions = {}): TuiController {
  const keymap = buildKeymap(loadKeyConfig(opts.configPath))
  const noColor = noColorRequested()
  let shadeOverride = process.env.COLORFGBG ?? ""
  let lastFrame: Frame | null = null
  let started = false
  let stopped = false

  const state: TuiState = {
    mode: "normal",
    pane: "list",
    chats: [],
    drafts: [],
    selectedChat: "",
    listCursor: 0,
    listScroll: 0,
    filter: "",
    messages: {},
    threadScroll: -1,
    loadingOlder: false,
    hasMore: {},
    composer: "",
    composerCursor: 0,
    send: { status: "idle", text: "", queuedAt: 0, error: "" },
    connection: "connecting",
    connectionDetail: "",
    hubConnected: false,
    canSend: false,
    error: "",
    notice: "",
    now: nowSeconds(),
  }

  const conn = new HubConnection({
    socket: opts.socket,
    token: opts.token,
    profile: opts.profile,
    timeoutMs: opts.timeoutMs,
    backoffMs: opts.backoffMs,
    maxBackoffMs: opts.maxBackoffMs,
    onEvent: (ev) => {
      handleEvent(ev)
      redraw()
    },
    onState: (connection, detail) => {
      state.connection = connection
      state.connectionDetail = detail
      if (connection !== "connected") state.hubConnected = false
      redraw()
    },
    onReconnect: () => {
      void refresh()
    },
  })

  function redraw(): void {
    lastFrame?.redraw()
  }

  function visibleChats(): ChatView[] {
    return filterChats(state.chats, state.filter)
  }

  function currentDraft(): DraftView | null {
    if (!state.selectedChat) return null
    for (const draft of state.drafts) {
      if (draft.chatId === state.selectedChat && (draft.state === "pending" || draft.stale)) return draft
    }
    return null
  }

  function syncDraftMarkers(): void {
    const pending = new Set<string>()
    for (const draft of state.drafts) {
      if (draft.state === "pending" || draft.stale) pending.add(draft.chatId)
    }
    for (const chat of state.chats) chat.hasDraft = pending.has(chat.id)
  }

  function syncComposerToChat(): void {
    const draft = currentDraft()
    state.composer = draft ? draft.text : ""
    state.composerCursor = state.composer.length
    state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
  }

  function clampListCursor(): void {
    const list = visibleChats()
    state.listCursor = clamp(state.listCursor, 0, Math.max(0, list.length - 1))
  }

  function selectChat(chatId: string): void {
    if (!chatId) return
    state.selectedChat = chatId
    const list = visibleChats()
    const index = list.findIndex((chat) => chat.id === chatId)
    if (index >= 0) state.listCursor = index
    state.threadScroll = -1
    state.notice = ""
    state.error = ""
    syncComposerToChat()
    void loadMessages(chatId)
    redraw()
  }

  function moveList(delta: number): void {
    const list = visibleChats()
    if (list.length === 0) return
    state.listCursor = clamp(state.listCursor + delta, 0, list.length - 1)
    const chat = list[state.listCursor]
    if (chat) selectChat(chat.id)
  }

  async function refresh(): Promise<void> {
    try {
      const [statusRaw, chatsRaw, draftsRaw] = await Promise.all([
        conn.call("status"),
        conn.call("chats", { limit: 200 }),
        conn.call("draft.list"),
      ])
      if (stopped) return
      const status = statusRaw && typeof statusRaw === "object" ? (statusRaw as Record<string, unknown>) : {}
      state.hubConnected = bool(status.connected)
      state.canSend = bool(status.send_allowed)
      const chats: ChatView[] = []
      for (const raw of rows(chatsRaw)) {
        const chat = normalizeChat(raw)
        if (chat) chats.push(chat)
      }
      state.chats = sortChats(chats)
      const drafts: DraftView[] = []
      for (const raw of rows(draftsRaw)) {
        const draft = normalizeDraft(raw)
        if (draft) drafts.push(draft)
      }
      state.drafts = drafts
      syncDraftMarkers()
      clampListCursor()
      const list = visibleChats()
      if (!state.selectedChat || !list.some((chat) => chat.id === state.selectedChat)) {
        const first = list[0]
        if (first) {
          state.selectedChat = first.id
          state.listCursor = 0
          syncComposerToChat()
          await loadMessages(first.id)
        }
      } else {
        await loadMessages(state.selectedChat)
      }
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  async function loadMessages(chatId: string, before?: string): Promise<void> {
    const params: Record<string, unknown> = { chat: chatId, limit: 50 }
    if (before !== undefined) params.before = before
    try {
      const raw = await conn.call("read", params)
      if (stopped) return
      const incoming: MessageView[] = []
      for (const item of rows(raw)) {
        const msg = normalizeMessage(item)
        if (msg) incoming.push(msg)
      }
      incoming.sort((a, b) => a.time - b.time)
      const existing = state.messages[chatId] ?? []
    if (before !== undefined) {
        const seen = new Set(existing.map((msg) => msg.id))
        const older = incoming.filter((msg) => !seen.has(msg.id))
        state.messages[chatId] = [...older, ...existing]
        state.hasMore[chatId] = incoming.length >= 50
        state.threadScroll = Math.max(0, state.threadScroll + older.length)
      } else {
        const seen = new Set(incoming.map((msg) => msg.id))
        const extra = existing.filter((msg) => !seen.has(msg.id) && msg.id.startsWith("local-"))
        state.messages[chatId] = [...incoming, ...extra]
        state.hasMore[chatId] = incoming.length >= 50
        state.threadScroll = -1
      }
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  async function openChat(chatId: string): Promise<void> {
    selectChat(chatId)
    if (isSinglePane()) state.pane = "thread"
    await loadMessages(chatId)
  }

  async function loadOlder(): Promise<void> {
    const chatId = state.selectedChat
    if (!chatId || state.loadingOlder || state.hasMore[chatId] === false) return
    const list = state.messages[chatId] ?? []
    const first = list[0]
    if (!first || first.time <= 0) return
    state.loadingOlder = true
    redraw()
    await loadMessages(chatId, String(first.time))
    state.loadingOlder = false
    redraw()
  }

  function upsertChatFromMessage(msg: MessageView): void {
    const index = state.chats.findIndex((chat) => chat.id === msg.chat)
    if (index >= 0) {
      const chat = state.chats[index]
      if (!chat) return
      chat.lastTime = Math.max(chat.lastTime, msg.time)
      chat.preview = msg.text
      if (!msg.fromMe && msg.chat !== state.selectedChat) chat.unread += 1
      if (!msg.fromMe && msg.chat === state.selectedChat) chat.unread = 0
      state.chats = sortChats(state.chats)
    } else if (msg.chat) {
      state.chats = sortChats([
        ...state.chats,
        {
          id: msg.chat,
          name: msg.chatName || msg.chat,
          group: false,
          unread: msg.fromMe || msg.chat === state.selectedChat ? 0 : 1,
          mentioned: false,
          pinned: false,
          archived: false,
          lastTime: msg.time,
          preview: msg.text,
          hasDraft: false,
        },
      ])
    }
  }

  function handleEvent(ev: Record<string, unknown>): void {
    const type = str(ev.type)
    if (type === "connection") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      state.hubConnected = bool(data.connected)
      return
    }
    if (type === "message" || type === "mention") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const msg = normalizeMessage(data.message ?? data)
      if (!msg) return
      upsertChatFromMessage(msg)
      const list = state.messages[msg.chat] ?? []
      if (!list.some((item) => item.id === msg.id)) {
        state.messages[msg.chat] = [...list, msg]
      }
      if (msg.chat === state.selectedChat) {
        if (state.threadScroll < 0) state.threadScroll = -1
        if (!msg.fromMe) {
          const chat = state.chats.find((item) => item.id === msg.chat)
          if (chat) chat.unread = 0
        }
        if (type === "mention") {
          const chat = state.chats.find((item) => item.id === msg.chat)
          if (chat) chat.mentioned = true
        }
      }
      return
    }
    if (type === "send.queued") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const sendsIn = num(data.sendsIn !== undefined ? data.sendsIn : data.sends_in, 0)
      state.send = { status: "queued", text: state.composer, queuedAt: nowSeconds() + sendsIn, error: "" }
      state.notice = `queued, sends in ${sendsIn}s`
      return
    }
    if (type.startsWith("draft.")) {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const draft = normalizeDraft(data.draft ?? data)
      if (!draft) return
      if (type === "draft.put") {
        const index = state.drafts.findIndex((item) => item.id === draft.id)
        if (index >= 0) state.drafts[index] = draft
        else state.drafts = [...state.drafts, draft]
        if (draft.chatId === state.selectedChat && state.mode !== "insert") {
          state.composer = draft.text
          state.composerCursor = state.composer.length
        }
      } else if (type === "draft.stale") {
        draft.stale = true
        const index = state.drafts.findIndex((item) => item.id === draft.id)
        if (index >= 0) state.drafts[index] = draft
        else state.drafts = [...state.drafts, draft]
      } else {
        state.drafts = state.drafts.filter((item) => item.id !== draft.id)
        if (draft.chatId === state.selectedChat && currentDraft() === null) {
          state.composer = ""
          state.composerCursor = 0
        }
      }
      syncDraftMarkers()
      return
    }
  }

  async function sendCurrent(): Promise<void> {
    const text = state.composer
    if (!text.trim() || !state.selectedChat) return
    const draft = currentDraft()
    if (draft && draft.stale) {
      state.error = "new message since this draft; discard it first (x)"
      state.send = { status: "failed", text, queuedAt: 0, error: state.error }
      redraw()
      return
    }
    if (draft) {
      await approveDraft()
      return
    }
    const chatId = state.selectedChat
    state.send = { status: "pending", text, queuedAt: state.now, error: "" }
    state.error = ""
    state.notice = "sending..."
    redraw()
    try {
      const result = await conn.call("send", { chat: chatId, text })
      if (stopped) return
      if (result && typeof result === "object") {
        const r = result as Record<string, unknown>
        if (r.queued === true) {
          const sendsIn = num(r.sendsIn !== undefined ? r.sendsIn : r.sends_in, 0)
          state.send = { status: "queued", text, queuedAt: nowSeconds() + sendsIn, error: "" }
          state.notice = `queued, sends in ${sendsIn}s`
          redraw()
          return
        }
      }
      if (state.composer === text) {
        state.composer = ""
        state.composerCursor = 0
      }
      state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
      state.notice = "sent"
      const local: MessageView = {
        id: `local-${state.now}-${text.length}`,
        chat: chatId,
        chatName: "",
        sender: "me",
        senderName: "Me",
        fromMe: true,
        text,
        time: nowSeconds(),
        replyTo: "",
        hasMedia: false,
      }
      const list = state.messages[chatId] ?? []
      state.messages[chatId] = [...list, local]
      state.threadScroll = -1
      upsertChatFromMessage(local)
    } catch (err) {
      if (stopped) return
      const message = describeError(err)
      state.send = { status: "failed", text, queuedAt: 0, error: message }
      state.error = message
      state.notice = ""
    }
    redraw()
  }

  async function approveDraft(): Promise<void> {
    const draft = currentDraft()
    if (!draft || !state.selectedChat) return
    if (draft.stale) {
      state.error = "new message since this draft"
      redraw()
      return
    }
    const text = state.composer
    state.send = { status: "pending", text, queuedAt: state.now, error: "" }
    state.notice = "approving draft..."
    redraw()
    try {
      await conn.call("draft.approve", { id: draft.id, text })
      if (stopped) return
      state.drafts = state.drafts.filter((item) => item.id !== draft.id)
      syncDraftMarkers()
      if (state.composer === text) {
        state.composer = ""
        state.composerCursor = 0
      }
      state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
      state.notice = "draft approved and sent"
    } catch (err) {
      if (stopped) return
      const message = describeError(err)
      state.send = { status: "failed", text, queuedAt: 0, error: message }
      state.error = message
      state.notice = ""
    }
    redraw()
  }

  async function discardDraft(): Promise<void> {
    const draft = currentDraft()
    if (!draft) return
    try {
      await conn.call("draft.discard", { id: draft.id })
      if (stopped) return
      state.drafts = state.drafts.filter((item) => item.id !== draft.id)
      syncDraftMarkers()
      if (state.selectedChat === draft.chatId) {
        state.composer = ""
        state.composerCursor = 0
      }
      state.notice = "draft discarded"
      state.error = ""
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  async function markRead(): Promise<void> {
    const chatId = state.selectedChat
    if (!chatId) return
    const chat = state.chats.find((item) => item.id === chatId)
    if (chat) {
      chat.unread = 0
      chat.mentioned = false
    }
    redraw()
    try {
      await conn.call("mark_read", { chat: chatId, read: true })
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
  }

  function nextUnread(): void {
    const list = visibleChats()
    if (list.length === 0) return
    for (let step = 1; step <= list.length; step++) {
      const index = (state.listCursor + step) % list.length
      const chat = list[index]
      if (chat && chat.unread > 0) {
        state.listCursor = index
        selectChat(chat.id)
        return
      }
    }
    state.notice = "no unread chats"
  }

  function runAction(action: ActionId, quit: () => void): boolean {
    switch (action) {
      case "quit":
        quit()
        return true
      case "down":
        if (state.pane === "thread") scrollThread(1)
        else moveList(1)
        return true
      case "up":
        if (state.pane === "thread") scrollThread(-1)
        else moveList(-1)
        return true
      case "top":
        if (state.pane === "thread") {
          state.threadScroll = 0
          void loadOlder()
        } else {
          state.listCursor = 0
          const first = visibleChats()[0]
          if (first) selectChat(first.id)
        }
        return true
      case "bottom":
        if (state.pane === "thread") state.threadScroll = -1
        else {
          const list = visibleChats()
          state.listCursor = Math.max(0, list.length - 1)
          const last = list[state.listCursor]
          if (last) selectChat(last.id)
        }
        return true
      case "next_chat":
        moveList(1)
        return true
      case "prev_chat":
        moveList(-1)
        return true
      case "next_unread":
        nextUnread()
        return true
      case "mark_read":
        void markRead()
        return true
      case "archive_chat":
        state.notice = "archive is not supported by the hub yet"
        return true
      case "delete_msg":
        state.notice = "delete is not supported by the hub yet"
        return true
      case "auto_compose":
        if (isSinglePane() && state.pane === "list") {
          state.pane = "thread"
        } else {
          state.pane = "composer"
          state.mode = "insert"
        }
        return true
      case "discard_draft":
        void discardDraft()
        return true
      case "find":
        state.mode = "filter"
        state.pane = "list"
        return true
      case "toggle_help":
        state.mode = state.mode === "help" ? "normal" : "help"
        return true
      case "next_page":
        if (state.pane === "thread") scrollThread(PAGE_STEP)
        else moveList(PAGE_STEP)
        return true
      case "prev_page":
        if (state.pane === "thread") scrollThread(-PAGE_STEP)
        else moveList(-PAGE_STEP)
        return true
      case "cancel":
        if (state.mode === "filter") {
          state.mode = "normal"
          state.filter = ""
        } else if (state.mode === "help") {
          state.mode = "normal"
        } else if (state.mode === "insert") {
          state.mode = "normal"
          state.pane = "thread"
        } else if (state.pane === "composer" || state.pane === "thread") {
          state.pane = "list"
        } else if (state.pane === "list") {
          state.pane = "thread"
        }
        return true
      case "send_msg":
        void sendCurrent()
        return true
      case "linebreak":
        insertText("\n")
        return true
      case "leave_insert":
        state.mode = "normal"
        state.pane = "thread"
        return true
      default:
        return false
    }
  }

  function scrollThread(delta: number): void {
    const list = state.messages[state.selectedChat] ?? []
    const total = threadRows(list, state.now).length
    if (state.threadScroll < 0) state.threadScroll = Math.max(0, total - 1)
    const next = clamp(state.threadScroll + delta, 0, Math.max(0, total - 1))
    state.threadScroll = next
    if (next === 0 && delta < 0) void loadOlder()
  }

  function insertText(text: string): void {
    const at = clamp(state.composerCursor, 0, state.composer.length)
    state.composer = state.composer.slice(0, at) + text + state.composer.slice(at)
    state.composerCursor = at + text.length
    if (state.send.status === "failed") state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
  }

  function handleFilterKey(key: Key): boolean {
    if (key.name === "escape") {
      state.mode = "normal"
      state.filter = ""
      clampListCursor()
      return true
    }
    if (key.name === "enter") {
      state.mode = "normal"
      const list = visibleChats()
      const chat = list[state.listCursor]
      if (chat) selectChat(chat.id)
      return true
    }
    if (key.name === "backspace") {
      state.filter = state.filter.slice(0, -1)
      state.listCursor = 0
      return true
    }
    if (key.name === "up" || key.name === "down") {
      moveList(key.name === "up" ? -1 : 1)
      return true
    }
    if (key.name === "char" && !key.ctrl && !key.alt && key.text) {
      state.filter += key.text
      state.listCursor = 0
      return true
    }
    return false
  }

  function handleInsertKey(key: Key): boolean {
    if (key.name === "escape") {
      state.mode = "normal"
      state.pane = "thread"
      return true
    }
    if (key.name === "enter" && !key.alt && !key.shift && !key.ctrl) {
      void sendCurrent()
      return true
    }
    if (key.name === "newline" || (key.name === "enter" && (key.alt || key.shift || key.ctrl))) {
      insertText("\n")
      return true
    }
    if (key.name === "paste") {
      insertText(key.text.replace(/\r\n|\r/g, "\n"))
      return true
    }
    if (key.name === "backspace") {
      const at = clamp(state.composerCursor, 0, state.composer.length)
      if (at > 0) {
        state.composer = state.composer.slice(0, at - 1) + state.composer.slice(at)
        state.composerCursor = at - 1
      }
      return true
    }
    if (key.name === "delete") {
      const at = clamp(state.composerCursor, 0, state.composer.length)
      if (at < state.composer.length) state.composer = state.composer.slice(0, at) + state.composer.slice(at + 1)
      return true
    }
    if (key.name === "left") {
      state.composerCursor = Math.max(0, state.composerCursor - 1)
      return true
    }
    if (key.name === "right") {
      state.composerCursor = Math.min(state.composer.length, state.composerCursor + 1)
      return true
    }
    if (key.name === "home") {
      state.composerCursor = 0
      return true
    }
    if (key.name === "end") {
      state.composerCursor = state.composer.length
      return true
    }
    if (key.name === "char" && !key.ctrl && !key.alt) {
      if (key.text) insertText(key.text)
      return true
    }
    return false
  }

  function keys(key: Key, quit: () => void): boolean {
    if (key.name === "reply") {
      const answer = key.text
      if (answer.startsWith("11;")) {
        shadeOverride = answer
        return true
      }
      if (answer.includes(";")) {
        shadeOverride = answer
        return true
      }
      return false
    }
    if (key.mouse) {
      return handleMouse(key)
    }
    if (key.event === "release") return false

    if (state.mode === "help") {
      if (key.name === "escape" || key.name === "enter" || key.name === "char") {
        state.mode = "normal"
        return true
      }
      return true
    }
    if (state.mode === "filter") return handleFilterKey(key)
    if (state.mode === "insert") {
      const action = keymap.action(key, "insert")
      if (action) return runAction(action, quit)
      return handleInsertKey(key)
    }

    const action = keymap.action(key, "normal")
    if (action) return runAction(action, quit)
    if (key.name === "enter" && state.pane === "list") {
      const list = visibleChats()
      const chat = list[state.listCursor]
      if (chat) {
        selectChat(chat.id)
        if (isSinglePane()) state.pane = "thread"
      }
      return true
    }
    return false
  }

  function handleMouse(key: Key): boolean {
    const mouse = key.mouse
    if (!mouse) return false
    const columns = appColumns()
    const rowsCount = appRows()
    const layout = layoutFor(columns, rowsCount, state.pane)
    if (mouse.action === "scroll-up" || mouse.action === "scroll-down") {
      const delta = mouse.action === "scroll-up" ? -3 : 3
      if (layout.thread && inside(layout.thread, mouse.x, mouse.y)) {
        scrollThread(delta)
        return true
      }
      if (layout.list && inside(layout.list, mouse.x, mouse.y)) {
        state.listScroll = clamp(state.listScroll + delta, 0, Math.max(0, visibleChats().length - 1))
        return true
      }
      return false
    }
    if (mouse.action === "press" && mouse.button === "left") {
      if (layout.list && inside(layout.list, mouse.x, mouse.y)) {
        const row = mouse.y - layout.list.y - 1
        const chat = visibleChats()[state.listScroll + row]
        if (chat) {
          state.listCursor = state.listScroll + row
          selectChat(chat.id)
          if (layout.panes.length === 1) state.pane = "thread"
        }
        return true
      }
      if (layout.thread && inside(layout.thread, mouse.x, mouse.y)) {
        state.pane = "thread"
        return true
      }
      if (layout.composer && inside(layout.composer, mouse.x, mouse.y)) {
        state.pane = "composer"
        state.mode = "insert"
        return true
      }
    }
    return false
  }

  let lastColumns = 80
  let lastRows = 24
  function appColumns(): number {
    return lastColumns
  }
  function appRows(): number {
    return lastRows
  }

  /** Whether the terminal is too narrow for more than one pane. */
  function isSinglePane(): boolean {
    return layoutFor(lastColumns, lastRows, state.pane).panes.length === 1
  }

  function view(frame: Frame): void {
    lastFrame = frame
    lastColumns = frame.rect.columns
    lastRows = frame.rect.rows
    state.now = nowSeconds()
    const background = frame.background
    const shade = background ? shadeOf(background) : shadeOfColorFgBg(shadeOverride)
    frame.theme = buildTheme(shade, noColor)
    const layout = layoutFor(frame.rect.columns, frame.rect.rows, state.pane)
    drawStatusBar(frame, layout.status, state)
    if (layout.list) drawListPane(frame, layout.list, state, visibleChats(), state.pane === "list")
    if (layout.thread) drawThreadPane(frame, layout.thread, state, state.pane === "thread")
    if (layout.composer) drawComposer(frame, layout.composer, state, currentDraft(), state.pane === "composer")
    drawWhichKey(frame, layout.hints, state, keymap)
    if (state.mode === "help") drawHelpOverlay(frame, keymap)
  }

  return {
    state,
    view,
    keys,
    async start() {
      if (started) return
      started = true
      conn.start()
      await refresh()
    },
    stop() {
      stopped = true
      conn.close()
    },
    refresh,
    openChat,
    loadOlder,
    sendCurrent,
    approveDraft,
    discardDraft,
    markRead,
    nextUnread,
    selectChat,
  }
}

/** Runs the TUI in the terminal until the user quits. */
export async function runTui(opts: RunTuiOptions = {}): Promise<number> {
  const controller = createTui(opts)
  let appHandle: { stop: () => void; done: () => Promise<number>; redraw: () => void; focus: (id: string) => boolean } | null = null
  const options: AppOptions = {
    mouse: { motion: false },
    surfaces: false,
    view: controller.view,
    keys: (key) => controller.keys(key, () => appHandle?.stop()),
    onSignal: () => {
      controller.stop()
    },
  }
  if (opts.run) {
    opts.run(options)
    await controller.start()
    return 0
  }
  appHandle = runApp(options)
  // tui-sdk only asks OSC 11 itself when RGB surfaces are on. We keep surfaces
  // off (no RGB cells), so ask for the background here; the reply arrives as a
  // `reply` key and only selects which ANSI palette indexes we emphasize.
  if (process.stdout.isTTY && process.env.TERM !== "linux") {
    process.stdout.write("\x1b]11;?\x07")
  }
  await controller.start()
  const code = await appHandle.done()
  controller.stop()
  return code
}

export { ACTIONS }
