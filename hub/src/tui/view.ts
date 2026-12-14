// The TUI's drawing. Every color here comes from the theme's roles, which are
// ANSI palette indexes and the terminal's default fg/bg: no RGB anywhere.

import { type Frame, type Rect, type StyleInput, text, truncate, widthOf, wrap } from "tui"
import { type ActionId, type Keymap } from "./keymap.ts"
import { type ChatView, type MessageView, dayKey, fmtDay, fmtTime } from "./model.ts"
import type { TuiState } from "./main.ts"

function boxOf(rect: Rect): { x: number; y: number; columns: number; rows: number } {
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

/**
 * The one-line label of a chat in the list: markers, name, a preview when there is room, and
 * the unread badge or last time at the right edge. Listbox draws labels as plain text, so every
 * cue has to be a character here.
 */
export function chatLabel(chat: ChatView, columns: number): string {
  const markers = `${chat.pinned ? "*" : ""}${chat.mentioned ? "@" : ""}${chat.hasDraft ? "~" : ""}`
  const tail = chat.unread > 0 ? `[${chat.unread > 99 ? "99+" : chat.unread}]` : fmtTime(chat.lastTime)
  const left = `${markers}${markers === "" ? "" : " "}${chat.name}`
  const budget = Math.max(1, columns - widthOf(tail) - 1)
  let line = left
  if (chat.preview !== "" && widthOf(left) + 4 < budget) line = `${left}  ${chat.preview.replace(/\s+/g, " ")}`
  line = truncate(line, budget)
  const pad = Math.max(1, columns - widthOf(line) - widthOf(tail))
  return `${line}${" ".repeat(pad)}${tail}`
}

/** One drawn row of the transcript. */
export interface TranscriptRow {
  kind: "day" | "head" | "quote" | "body" | "gap"
  text: string
  /** The time shown after a sender's name on a head row. */
  time: string
  own: boolean
}

/**
 * The transcript as rows `columns` wide. A message is a head row (sender, time) once per run of
 * messages from one sender, then its text wrapped across as many rows as it needs, so nothing is
 * cut off. Day separators and reply quotes get their own rows.
 */
export function transcriptRows(list: MessageView[], columns: number, now: number): TranscriptRow[] {
  const out: TranscriptRow[] = []
  const indent = 2
  const width = Math.max(4, columns - indent)
  let previousDay = ""
  let previousSender = ""
  let previousFromMe = false
  for (const msg of list) {
    const day = dayKey(msg.time)
    const newDay = day !== previousDay
    if (newDay) {
      out.push({ kind: "day", text: fmtDay(msg.time, now), time: "", own: false })
      previousDay = day
      previousSender = ""
      previousFromMe = false
    }
    const sameGroup = !newDay && msg.sender === previousSender && msg.fromMe === previousFromMe && !msg.replyTo
    if (!sameGroup) {
      if (out.length > 0 && out[out.length - 1]?.kind !== "day") out.push({ kind: "gap", text: "", time: "", own: false })
      out.push({
        kind: "head",
        text: msg.fromMe ? "you" : msg.senderName || msg.sender,
        time: fmtTime(msg.time),
        own: msg.fromMe,
      })
    }
    if (msg.replyTo) {
      const quoted = truncate(`│ ${findQuoted(list, msg)}`, width)
      out.push({ kind: "quote", text: quoted, time: "", own: msg.fromMe })
    }
    const body = msg.text === "" && msg.hasMedia ? "[media]" : msg.text
    const lines = wrap(body, width)
    if (lines.length === 0) lines.push("")
    for (const line of lines) out.push({ kind: "body", text: line, time: "", own: msg.fromMe })
    previousSender = msg.sender
    previousFromMe = msg.fromMe
  }
  return out
}

/** The text of the message a message replies to, when it is in view. */
function findQuoted(list: MessageView[], msg: MessageView): string {
  if (!msg.replyTo) return ""
  for (const other of list) {
    if (other.id === msg.replyTo) return `${other.senderName || other.sender}: ${other.text.replace(/\s+/g, " ")}`
  }
  return `reply to ${msg.replyTo}`
}

/** Draws the rows of a transcript that fall in `rect`, from row `offset`. */
export function drawTranscriptRows(frame: Frame, rect: Rect, rows: TranscriptRow[], offset: number): void {
  const theme = frame.theme
  const box = boxOf(rect)
  for (let i = 0; i < box.rows; i++) {
    const row = rows[offset + i]
    if (!row) break
    const y = box.y + i
    const line = { x: box.x, y, columns: box.columns, rows: 1 }
    switch (row.kind) {
      case "gap":
        break
      case "day": {
        const label = ` ${row.text} `
        const ruleWidth = Math.max(0, Math.floor((box.columns - widthOf(label)) / 2))
        const left = "─".repeat(ruleWidth)
        const right = "─".repeat(Math.max(0, box.columns - ruleWidth - widthOf(label)))
        const x = text(frame, box.x, y, left, theme.muted, line)
        const x2 = text(frame, x, y, label, theme.heading, line)
        text(frame, x2, y, right, theme.muted, line)
        break
      }
      case "head": {
        const x = text(frame, box.x, y, row.text, row.own ? theme.primary : theme.info, line)
        text(frame, x, y, `  ${row.time}`, theme.muted, line)
        break
      }
      case "quote":
        text(frame, box.x + 2, y, row.text, theme.muted, line)
        break
      case "body":
        text(frame, box.x + 2, y, row.text, theme.selected, line)
        break
    }
  }
}

/** A horizontal rule with a label at the left and a status at the right. */
export function drawRule(
  frame: Frame,
  rect: Rect,
  label: string,
  labelStyle: StyleInput,
  status: string,
  statusStyle: StyleInput,
): void {
  const theme = frame.theme
  const box = boxOf(rect)
  text(frame, box.x, box.y, "─".repeat(box.columns), theme.muted, rect)
  const left = ` ${truncate(label, Math.max(1, box.columns - 6))} `
  text(frame, box.x + 1, box.y, left, labelStyle, rect)
  if (status !== "") {
    const right = ` ${truncate(status, Math.max(1, box.columns - widthOf(left) - 4))} `
    const x = box.x + box.columns - widthOf(right) - 1
    if (x > box.x + widthOf(left) + 1) text(frame, x, box.y, right, statusStyle, rect)
  }
}

/** A pane's title row; the focused pane's is drawn in the selection style. */
export function drawTitle(frame: Frame, rect: Rect, title: string, right: string, focused: boolean): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const style = focused ? theme.selection : theme.heading
  text(frame, box.x, box.y, " ".repeat(box.columns), style, rect)
  text(frame, box.x, box.y, ` ${truncate(title, Math.max(1, box.columns - 2))}`, style, rect)
  if (right !== "") {
    const rightWidth = widthOf(right)
    if (box.columns > widthOf(title) + rightWidth + 4) {
      text(frame, box.x + box.columns - rightWidth - 1, box.y, right, style, rect)
    }
  }
}

/** The vertical separator between the list and the main pane. */
export function drawSeparator(frame: Frame, rect: Rect): void {
  for (let y = rect.y; y < rect.y + rect.rows; y++) {
    text(frame, rect.x, y, "│", frame.theme.muted, rect)
  }
}

export type Hint = [action: ActionId | "", label: string]

/** Footer hints for a focus context; a key shown is the first one bound, so remaps show. */
export function hintsFor(keymap: Keymap, hints: readonly (readonly [string, string])[]): string {
  return hintParts(keymap, hints).join(" · ")
}

export function hintParts(keymap: Keymap, hints: readonly (readonly [string, string])[]): string[] {
  const parts: string[] = []
  for (const [key, label] of hints) {
    const bound = keymap.bindings[key as ActionId]
    const shown = bound && bound[0] ? bound[0] : key
    parts.push(`${shown} ${label}`)
  }
  return parts
}

/**
 * Fits hints to a width: when the line is too long, drops hints from the end but keeps the last
 * one (help), so the way to the full key list is always on screen.
 */
export function fitHints(parts: readonly string[], columns: number, separator = " · "): string {
  const list = [...parts]
  const help = list.length > 1 ? list.pop() : undefined
  while (list.length > 0) {
    const line = [...list, ...(help ? [help] : [])].join(separator)
    if (widthOf(line) <= columns) return line
    list.pop()
  }
  return help ?? ""
}

/** The which-key footer: what the keys do in the focused pane. */
export function drawFooter(frame: Frame, rect: Rect, state: TuiState, keymap: Keymap): void {
  const theme = frame.theme
  const box = boxOf(rect)
  let line: string
  if (state.mode === "help") line = "esc close"
  else if (state.mode === "confirm") line = "y confirm · n/esc cancel"
  else if (state.mode === "filter") line = "type to filter · enter pick · esc clear"
  else if (state.pane === "composer") {
    line = `enter send · shift+enter newline · ${hintsFor(keymap, [["tab", "pane"], ["toggle_help", "help"]])} · esc back`
  } else if (state.pane === "thread") {
    line = fitHints(hintParts(keymap, [
      ["down", "scroll"],
      ["top", "top"],
      ["bottom", "end"],
      ["auto_compose", "compose"],
      ["discard_draft", "discard draft"],
      ["tab", "pane"],
      ["cancel", "back"],
      ["toggle_help", "help"],
    ]), box.columns - (state.notice === "" ? 0 : widthOf(state.notice) + 3))
  } else {
    line = fitHints(hintParts(keymap, [
      ["open", "open"],
      ["down", "move"],
      ["find", "filter"],
      ["auto_compose", "compose"],
      ["mark_read", "read"],
      ["next_unread", "unread"],
      ["tab", "pane"],
      ["quit", "quit"],
      ["toggle_help", "help"],
    ]), box.columns - (state.notice === "" ? 0 : widthOf(state.notice) + 3))
  }
  if (state.notice !== "") line = `${state.notice} · ${line}`
  text(frame, box.x, box.y, truncate(line, box.columns), theme.muted, rect)
}

/** The lines of the help dialog: every binding and what it does. */
export function helpLines(keymap: Keymap): string[] {
  return keymap.help().map((entry) => {
    const keys = entry.keys.join(", ")
    return `${keys.padEnd(18)} ${entry.description}`
  })
}
