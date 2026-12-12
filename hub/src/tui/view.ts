// The TUI's drawing. Every color here comes from the theme's roles, which are
// ANSI palette indexes and the terminal's default fg/bg: no RGB anywhere.

import { type Frame, type Rect, paint, text, truncate, widthOf } from "tui"
import { ACTIONS, type Keymap } from "./keymap.ts"
import { type ChatView, type DraftView, type MessageView, dayKey, fmtDay, fmtTime } from "./model.ts"
import type { TuiState } from "./main.ts"

export interface Box {
  x: number
  y: number
  columns: number
  rows: number
}

export function inside(box: Box, x: number, y: number): boolean {
  return x >= box.x && x < box.x + box.columns && y >= box.y && y < box.y + box.rows
}

function boxOf(rect: Rect): Box {
  return { x: rect.x, y: rect.y, columns: rect.columns, rows: rect.rows }
}

/** The status bar: connection state, the chat count and the current chat. */
export function drawStatusBar(frame: Frame, rect: Rect, state: TuiState): void {
  const styles = frame.styles
  const theme = frame.theme
  const box = boxOf(rect)
  const stateText =
    state.connection === "connected"
      ? state.hubConnected
        ? "connected"
        : "hub up, whatsapp down"
      : state.connection === "connecting"
        ? "connecting…"
        : state.connection === "reconnecting"
          ? "reconnecting…"
          : "offline"
  const stateStyle =
    state.connection === "connected" && state.hubConnected
      ? theme.success
      : state.connection === "offline" || state.connection === "reconnecting"
        ? theme.destructive
        : theme.warning
  const left = " wa "
  let x = text(frame, box.x, box.y, left, theme.heading, rect)
  x = text(frame, x, box.y, stateText, stateStyle, rect)
  const count = `${state.chats.length} chats`
  x = text(frame, x, box.y, `  ${count}`, theme.muted, rect)
  if (state.selectedChat) {
    const chat = state.chats.find((item) => item.id === state.selectedChat)
    const name = chat ? chat.name : state.selectedChat
    text(frame, x, box.y, `  ${name}`, theme.info, rect)
  }
  const right = state.canSend ? "human" : "read-only"
  const rightWidth = widthOf(right)
  if (box.columns > rightWidth + 4) {
    text(frame, box.x + box.columns - rightWidth, box.y, right, theme.muted, rect)
  }
}

/** The chat list: pinned first, badges, mentions, drafts, previews. */
export function drawListPane(
  frame: Frame,
  rect: Rect,
  state: TuiState,
  chats: ChatView[],
  focused: boolean,
): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const header = state.filter === "" ? "chats" : `filter: ${state.filter}`
  text(frame, box.x, box.y, truncate(header, box.columns), theme.heading, rect)
  if (chats.length === 0) {
    text(frame, box.x, box.y + 1, state.filter === "" ? "no chats" : "no match", theme.muted, rect)
    return
  }
  const rows = Math.max(0, box.rows - 1)
  const maxScroll = Math.max(0, chats.length - rows)
  const scroll = Math.min(state.listScroll, maxScroll)
  const end = Math.min(chats.length, scroll + rows)
  for (let row = scroll; row < end; row++) {
    const chat = chats[row]
    if (!chat) continue
    const y = box.y + 1 + (row - scroll)
    const line = { x: box.x, y, columns: box.columns, rows: 1 }
    if (row === state.listCursor && focused) {
      paint(frame, line, frame.styles.style(theme.selection))
    }
    let x = box.x
    if (chat.pinned) x = text(frame, x, y, "*", theme.primary, line)
    if (chat.mentioned) x = text(frame, x, y, "@", theme.warning, line)
    if (chat.hasDraft) x = text(frame, x, y, "~", theme.info, line)
    if (chat.pinned || chat.mentioned || chat.hasDraft) x = text(frame, x, y, " ", theme.muted, line)
    if (chat.unread > 0) {
      const badge = `[${chat.unread > 99 ? "99+" : chat.unread}]`
      x = text(frame, x, y, badge, theme.warning, line)
      x = text(frame, x, y, " ", theme.muted, line)
    }
    const right = chat.unread > 0 ? "" : fmtTime(chat.lastTime)
    const rightWidth = right === "" ? 0 : widthOf(right) + 1
    const nameBudget = Math.max(0, box.x + box.columns - x - rightWidth)
    const name = truncate(chat.name, Math.max(1, Math.floor(nameBudget * 0.55)))
    const nameWidth = widthOf(name)
    const nameStyle = chat.unread > 0 ? { bold: true } : theme.selected
    x = text(frame, x, y, name, nameStyle, line)
    if (right !== "") {
      text(frame, box.x + box.columns - widthOf(right), y, right, theme.muted, line)
    }
    const previewBudget = Math.max(0, box.x + box.columns - x - 1)
    const preview = chat.preview === "" ? "" : truncate(chat.preview, previewBudget)
    if (preview !== "") {
      text(frame, x, y, ` ${preview}`, theme.muted, line)
    }
  }
}

/** One row of the thread: a day separator, a quote, or a message. */
export interface ThreadRow {
  kind: "day" | "quote" | "message"
  text: string
  msg?: MessageView
}

/** Builds the thread's rows, grouping consecutive messages from one sender. */
export function threadRows(list: MessageView[], now: number): ThreadRow[] {
  const out: ThreadRow[] = []
  let previousDay = ""
  let previousSender = ""
  let previousFromMe = false
  for (const msg of list) {
    const day = dayKey(msg.time)
    if (day !== previousDay) {
      out.push({ kind: "day", text: fmtDay(msg.time, now) })
      previousDay = day
      previousSender = ""
      previousFromMe = false
    }
    if (msg.replyTo) {
      out.push({ kind: "quote", text: `│ ${findQuoted(list, msg)}`, msg })
    }
    const sameGroup = msg.sender === previousSender && msg.fromMe === previousFromMe
    const label = msg.fromMe ? "you" : msg.senderName || msg.sender
    const prefix = sameGroup ? "  " : `${label}: `
    out.push({ kind: "message", text: `${prefix}${msg.text}`, msg })
    previousSender = msg.sender
    previousFromMe = msg.fromMe
  }
  return out
}

/** The message thread: day separators, sender names, times, reply quotes. */
export function drawThreadPane(frame: Frame, rect: Rect, state: TuiState, focused: boolean): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const list = state.messages[state.selectedChat] ?? []
  const chat = state.chats.find((item) => item.id === state.selectedChat)
  const title = chat ? chat.name : state.selectedChat ? state.selectedChat : "no chat open"
  text(frame, box.x, box.y, truncate(title, box.columns), theme.heading, rect)
  const rows = Math.max(0, box.rows - 1)
  if (list.length === 0) {
    if (state.loadingOlder) text(frame, box.x, box.y + 1, "loading older messages…", theme.muted, rect)
    else text(frame, box.x, box.y + 1, "no messages", theme.muted, rect)
    return
  }
  const lines = threadRows(list, state.now)
  const total = lines.length
  const offset = state.threadScroll < 0 ? Math.max(0, total - rows) : Math.min(state.threadScroll, Math.max(0, total - rows))
  const end = Math.min(total, offset + rows)
  for (let index = offset; index < end; index++) {
    const row = lines[index]
    if (!row) continue
    const y = box.y + 1 + (index - offset)
    const line = { x: box.x, y, columns: box.columns, rows: 1 }
    if (row.kind === "day") {
      text(frame, box.x, y, truncate(row.text, box.columns), theme.heading, line)
      continue
    }
    if (row.kind === "quote") {
      text(frame, box.x, y, truncate(row.text, box.columns), theme.muted, line)
      continue
    }
    const msg = row.msg
    if (!msg) continue
    const time = fmtTime(msg.time)
    const body = truncate(row.text, Math.max(1, box.columns - widthOf(time) - 1))
    const isOwn = msg.fromMe
    text(frame, box.x, y, body, isOwn ? theme.primary : theme.selected, line)
    const timeX = box.x + box.columns - widthOf(time)
    if (timeX > box.x + widthOf(body)) text(frame, timeX, y, time, theme.muted, line)
  }
  if (offset === 0 && state.hasMore[state.selectedChat] !== false) {
    text(frame, box.x, box.y, " ↑ older", theme.muted, rect)
  }
}

/** The text of the message a message replies to, when it is in view. */
function findQuoted(list: MessageView[], msg: MessageView): string {
  if (!msg.replyTo) return ""
  for (const other of list) {
    if (other.id === msg.replyTo) return `${other.senderName || other.sender}: ${other.text}`
  }
  return `reply to ${msg.replyTo}`
}

/** The composer: the text, its state, and a pending agent draft's label. */
export function drawComposer(
  frame: Frame,
  rect: Rect,
  state: TuiState,
  draft: DraftView | null,
  focused: boolean,
): void {
  const theme = frame.theme
  const box = boxOf(rect)
  let header = focused ? "compose" : "composer"
  let headerStyle = theme.heading
  if (draft) {
    header = draft.stale ? `draft from ${draft.agent} (stale)` : `draft from ${draft.agent}`
    headerStyle = draft.stale ? theme.warning : theme.info
  }
  text(frame, box.x, box.y, truncate(header, box.columns), headerStyle, rect)

  let statusLine = ""
  let statusStyle = theme.muted
  if (draft && draft.stale) {
    statusLine = "new message since this draft"
    statusStyle = theme.warning
  } else if (state.send.status === "pending") {
    statusLine = "sending…"
    statusStyle = theme.info
  } else if (state.send.status === "queued") {
    statusLine = `queued, sends in ${Math.max(0, state.send.queuedAt - state.now)}s`
    statusStyle = theme.info
  } else if (state.send.status === "failed") {
    statusLine = `failed: ${state.send.error}`
    statusStyle = theme.destructive
  } else if (state.error !== "") {
    statusLine = state.error
    statusStyle = theme.destructive
  }
  if (statusLine.length > box.columns && box.columns > 12) {
    statusLine = statusLine.slice(0, box.columns - 1) + "…"
  }

  const bodyRows = Math.max(1, box.rows - 1 - (statusLine === "" ? 0 : 1))
  const lines = state.composer.split("\n")
  const start = Math.max(0, lines.length - bodyRows)
  for (let row = 0; row < bodyRows; row++) {
    const index = start + row
    if (index >= lines.length) break
    const y = box.y + 1 + row
    const line = { x: box.x, y, columns: box.columns, rows: 1 }
    const value = lines[index] ?? ""
    const style = state.send.status === "failed" ? theme.destructive : theme.selected
    text(frame, box.x, y, truncate(value, box.columns), style, line)
    if (focused && index === lines.length - 1) {
      const cursorX = box.x + Math.min(box.columns - 1, widthOf(value))
      frame.cursor = { x: cursorX, y }
    }
  }
  if (statusLine !== "") {
    text(frame, box.x, box.y + box.rows - 1, truncate(statusLine, box.columns), statusStyle, {
      x: box.x,
      y: box.y + box.rows - 1,
      columns: box.columns,
      rows: 1,
    })
  }
}

/** The which-key hint bar on the bottom line. */
export function drawWhichKey(frame: Frame, rect: Rect, state: TuiState, keymap: Keymap): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const hints: string[] = []
  if (state.mode === "insert") {
    hints.push("enter send", "alt+enter newline", "esc normal")
  } else if (state.mode === "filter") {
    hints.push("type to filter", "enter open", "esc clear")
  } else if (state.mode === "help") {
    hints.push("esc close")
  } else {
    hints.push("j/k move", "i compose", "e read", "J unread", "/ filter", "? help", "q quit")
  }
  if (state.notice !== "") hints.push(state.notice)
  text(frame, box.x, box.y, truncate(hints.join(" · "), box.columns), theme.muted, rect)
}

/** The help overlay: every binding and what it does. */
export function drawHelpOverlay(frame: Frame, keymap: Keymap): void {
  const theme = frame.theme
  const entries = keymap.help()
  const rect = frame.rect
  const width = Math.min(rect.columns - 4, 64)
  const height = Math.min(rect.rows - 2, entries.length + 4)
  const box: Rect = {
    x: Math.max(0, Math.floor((rect.columns - width) / 2)),
    y: Math.max(0, Math.floor((rect.rows - height) / 2)),
    columns: Math.max(10, width),
    rows: Math.max(3, height),
  }
  paint(frame, box, frame.styles.style(theme.selection))
  text(frame, box.x + 1, box.y, truncate("wa tui — keys", box.columns - 2), theme.heading, box)
  let y = box.y + 1
  for (const entry of entries) {
    if (y >= box.y + box.rows - 1) break
    const keys = entry.keys.join(", ")
    const label = `${entry.description} (${entry.scope})`
    const line = `${keys.padEnd(16)} ${label}`
    text(frame, box.x + 1, y, truncate(line, box.columns - 2), theme.selected, box)
    y++
  }
  if (y < box.y + box.rows - 1) {
    text(frame, box.x + 1, y, truncate("esc to close", box.columns - 2), theme.muted, box)
  }
}

export { ACTIONS }
