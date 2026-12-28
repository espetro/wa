// The TUI's drawing. Every color here comes from the theme's roles, which are
// ANSI palette indexes and the terminal's default fg/bg: no RGB anywhere.

import { type Frame, type Rect, type StyleInput, type Theme, text, truncate, widthOf, wrap } from "tui"
import { type I18n, type Translate, createI18n } from "./i18n/index.ts"
import { type ActionId, type Keymap } from "./keymap.ts"
import { type ChatView, type MessageView, dayKey, fmtDay, fmtTime } from "./model.ts"
import type { TuiState } from "./main.ts"
import { type HealthTone, healthLabel } from "./health-view.ts"

function boxOf(rect: Rect): { x: number; y: number; columns: number; rows: number } {
  return { x: rect.x, y: rect.y, columns: rect.columns, rows: rect.rows }
}

/** The status bar: connection state, the chat count and the current chat. */
export function drawStatusBar(frame: Frame, rect: Rect, state: TuiState): void {
  const styles = frame.styles
  const theme = frame.theme
  const box = boxOf(rect)
  const t = state.i18n.t
  const wa = state.connection === "connected" && state.health ? healthLabel(state.health, state.i18n) : null
  const stateText = wa
    ? wa.text
    : state.connection === "connected"
      ? state.hubConnected
        ? t("status.connected")
        : t("status.hubDown")
      : state.connection === "connecting"
        ? t("status.connecting")
        : state.connection === "reconnecting"
          ? t("status.reconnecting")
          : t("status.offline")
  const toneStyle = (tone: HealthTone): StyleInput =>
    tone === "success" ? theme.success : tone === "destructive" ? theme.destructive : tone === "info" ? theme.info : tone === "warning" ? theme.warning : theme.muted
  const stateStyle = wa
    ? toneStyle(wa.tone)
    : state.connection === "connected" && state.hubConnected
      ? theme.success
      : state.connection === "offline" || state.connection === "reconnecting"
        ? theme.destructive
        : theme.warning
  const left = " wa "
  let x = text(frame, box.x, box.y, left, theme.heading, rect)
  x = text(frame, x, box.y, stateText, stateStyle, rect)
  const count = t("status.chats", { count: state.chats.filter((chat) => chat.archived === state.showArchived).length })
  x = text(frame, x, box.y, `  ${count}`, theme.muted, rect)
  if (state.selectedChat) {
    const chat = state.chats.find((item) => item.id === state.selectedChat)
    const name = chat ? chat.name : state.selectedChat
    x = text(frame, x, box.y, `  ${name}`, theme.info, rect)
  }
  // The health "last updated" stamp: the user sees when the client last moved
  // without having to open the health dialog.
  if (state.health && state.health.lastConnected) {
    const lastAt = state.health.lastConnected
    const now = state.now
    const sameDay = dayKey(lastAt) === dayKey(now)
    const when = sameDay
      ? fmtTime(lastAt)
      : `${fmtDay(lastAt, now, { today: t("transcript.today"), yesterday: t("transcript.yesterday"), date: state.i18n.date })} ${fmtTime(lastAt)}`
    x = text(frame, x, box.y, `  ${t("status.lastUpdated", { when })}`, theme.muted, rect)
  }
  const right = state.canSend ? t("status.profileHuman") : t("status.profileReadOnly")
  const rightWidth = widthOf(right)
  if (box.columns > rightWidth + 4) {
    text(frame, box.x + box.columns - rightWidth, box.y, right, theme.muted, rect)
  }
  // Queue badge: a small Q:n indicator when there are pending messages. The
  // number is plain text, not a counted noun: the badge is a marker, not a
  // sentence, so it does not pluralize.
  const queueCount = state.queue.filter((item) => item.state === "queued" || item.state === "sending").length
  if (queueCount > 0 && box.columns > rightWidth + 4 + 5) {
    const badge = `${t("status.queueBadge")}:${queueCount}`
    const badgeWidth = widthOf(badge)
    if (box.columns > rightWidth + 4 + badgeWidth + 1) {
      text(frame, box.x + box.columns - rightWidth - badgeWidth - 1, box.y, badge, theme.muted, rect)
    }
  }
}

/**
 * The one-line label of a chat in the list: markers, name, a preview when there is room, and
 * the unread badge or last time at the right edge. Listbox draws labels as plain text, so every
 * cue has to be a character here.
 */
export function chatLabel(chat: ChatView, columns: number): string {
  const markers = `${chat.pinned ? "*" : ""}${chat.mentioned ? "@" : ""}${chat.hasDraft ? "~" : ""}`
  // The kind of the chat, so a group is told from a 1:1 at a glance: a filled
  // diamond for a group, a hollow one for a 1:1, a circled one for a group
  // that belongs to a community.
  const kind = chat.communityJid !== "" ? "◎" : chat.group ? "◆" : "◇"
  const markersWithKind = `${markers}${markers === "" ? "" : " "}${kind}`
  const tail = chat.unread > 0 ? `[${chat.unread > 99 ? "99+" : chat.unread}]` : fmtTime(chat.lastTime)
  const left = `${markersWithKind}${markersWithKind === "" ? "" : " "}${chat.name}`
  const budget = Math.max(1, columns - widthOf(tail) - 1)
  let line = left
  if (chat.preview !== "" && widthOf(left) + 4 < budget) line = `${left}  ${chat.preview.replace(/\s+/g, " ")}`
  line = truncate(line, budget)
  const pad = Math.max(1, columns - widthOf(line) - widthOf(tail))
  return `${line}${" ".repeat(pad)}${tail}`
}

const defaultI18n: I18n = createI18n({ locale: "en" })

/** One drawn row of the transcript. */
export interface TranscriptRow {
  kind: "day" | "head" | "quote" | "body" | "gap"
  text: string
  /** The time shown after a sender's name on a head row. */
  time: string
  own: boolean
  /** The message this row belongs to (a head row: the first message of its run). */
  msgId?: string
}

/**
 * The transcript as rows `columns` wide. A message is a head row (sender, time) once per run of
 * messages from one sender, then its text wrapped across as many rows as it needs, so nothing is
 * cut off. Day separators and reply quotes get their own rows.
 */
export function transcriptRows(list: MessageView[], columns: number, now: number, i18n: I18n = defaultI18n): TranscriptRow[] {
  const t = i18n.t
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
      out.push({ kind: "day", text: fmtDay(msg.time, now, { today: t("transcript.today"), yesterday: t("transcript.yesterday"), date: i18n.date }), time: "", own: false })
      previousDay = day
      previousSender = ""
      previousFromMe = false
    }
    const sameGroup = !newDay && msg.sender === previousSender && msg.fromMe === previousFromMe && !msg.replyTo
    if (!sameGroup) {
      if (out.length > 0 && out[out.length - 1]?.kind !== "day") out.push({ kind: "gap", text: "", time: "", own: false })
      out.push({
        kind: "head",
        text: msg.fromMe ? t("transcript.you") : msg.senderName || msg.sender,
        time: fmtTime(msg.time),
        own: msg.fromMe,
        msgId: msg.id,
      })
    }
    if (msg.replyTo) {
      const quoted = truncate(`│ ${findQuoted(list, msg, t)}`, width)
      out.push({ kind: "quote", text: quoted, time: "", own: msg.fromMe, msgId: msg.id })
    }
    const body = msg.text === "" && msg.hasMedia ? t("transcript.media") : msg.text
    const lines = wrap(body, width)
    if (lines.length === 0) lines.push("")
    for (const line of lines) out.push({ kind: "body", text: line, time: "", own: msg.fromMe, msgId: msg.id })
    previousSender = msg.sender
    previousFromMe = msg.fromMe
  }
  return out
}

function pad2n(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** One message as WhatsApp Web pastes it: `[14:32, 15/1/2027] Ana: text`. */
export function copyLine(msg: MessageView, t: Translate): string {
  const d = new Date(msg.time * 1000)
  const stamp = `${pad2n(d.getHours())}:${pad2n(d.getMinutes())}, ${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`
  const who = msg.fromMe ? t("transcript.you") : msg.senderName || msg.sender
  const body = msg.text === "" && msg.hasMedia ? t("transcript.media") : msg.text
  return `[${stamp}] ${who}: ${body}`
}

/** The text of the message a message replies to, when it is in view. */
function findQuoted(list: MessageView[], msg: MessageView, t: Translate): string {
  if (!msg.replyTo) return ""
  for (const other of list) {
    if (other.id === msg.replyTo) return `${other.senderName || other.sender}: ${other.text.replace(/\s+/g, " ")}`
  }
  return t("transcript.replyTo", { id: msg.replyTo })
}

/** What the transcript marks on top of the messages. */
export interface RowMarks {
  /** Selected messages (the range and the marked ones). */
  selected: ReadonlySet<string>
  /** The message the cursor is on, or "". */
  cursor: string
  /** The transcript has the focus: the cursor is drawn in the accent color, else dimmed. */
  focused: boolean
}

/** The marker at the end of the cursor message's first row, plain enough for any ANSI terminal. */
export const CURSOR_MARK = "◀"

/** Draws the rows of a transcript that fall in `rect`, from row `offset`. */
export function drawTranscriptRows(frame: Frame, rect: Rect, rows: TranscriptRow[], offset: number, marks?: RowMarks): void {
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
      case "body": {
        const marked = marks !== undefined && row.msgId !== undefined && marks.selected.has(row.msgId)
        text(frame, box.x + 2, y, row.text, marked ? { ...(theme.selected as StyleInput), inverse: true } : theme.selected, line)
        break
      }
    }
    if (marks && row.msgId !== undefined && row.kind !== "day" && row.kind !== "gap") {
      const picked = marks.selected.has(row.msgId)
      const here = marks.cursor === row.msgId
      const style = here && marks.focused ? theme.primary : theme.muted
      if (row.kind === "head") {
        // The first row starts with the sender, so its marks sit at the right edge: `✓ ◀`.
        if (picked || here) text(frame, box.x + box.columns - 4, y, `${picked ? "✓" : " "} ${here ? CURSOR_MARK : " "}`, style, line)
      } else if (picked || here) {
        text(frame, box.x, y, `${here ? "▌" : " "}${picked ? "✓" : " "}`, style, line)
      }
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
  ruleStyle?: StyleInput,
): void {
  const theme = frame.theme
  const box = boxOf(rect)
  text(frame, box.x, box.y, "─".repeat(box.columns), ruleStyle ?? theme.muted, rect)
  const left = ` ${truncate(label, Math.max(1, box.columns - 6))} `
  text(frame, box.x + 1, box.y, left, labelStyle, rect)
  if (status !== "") {
    const right = ` ${truncate(status, Math.max(1, box.columns - widthOf(left) - 4))} `
    const x = box.x + box.columns - widthOf(right) - 1
    if (x > box.x + widthOf(left) + 1) text(frame, x, box.y, right, statusStyle, rect)
  }
}

/**
 * The one style of a focused pane's title: the theme's accent (primary) swapped, so the row reads
 * as a solid accent bar. Unfocused titles are dim. The same function serves keys, mouse and
 * programmatic focus, since all of them end in `state.pane`.
 */
export function focusStyle(theme: Theme): StyleInput {
  return { ...(theme.primary as StyleInput), bold: true, inverse: true }
}

/** The glyph that marks the focused pane in the title row, so a monochrome terminal sees it too. */
export const FOCUS_MARK = "▶"

/** A pane's title row: an accent bar with a mark when focused, a dim label when not. */
export function drawTitle(frame: Frame, rect: Rect, title: string, right: string, focused: boolean): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const style = focused ? focusStyle(theme) : theme.muted
  text(frame, box.x, box.y, " ".repeat(box.columns), style, rect)
  const lead = focused ? `${FOCUS_MARK} ` : "  "
  text(frame, box.x, box.y, ` ${lead}${truncate(title, Math.max(1, box.columns - 4))}`, style, rect)
  if (right !== "") {
    const rightWidth = widthOf(right)
    if (box.columns > widthOf(title) + rightWidth + 6) {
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

export type Hint = [action: ActionId, label: string]

/** Footer hints for a focus context; a key shown is the first one bound, so remaps show. */
export function hintsFor(keymap: Keymap, hints: readonly Hint[]): string {
  return hintParts(keymap, hints).join(" · ")
}

export function hintParts(keymap: Keymap, hints: readonly Hint[]): string[] {
  const parts: string[] = []
  for (const [action, label] of hints) {
    const bound = keymap.bindings[action]
    const shown = bound && bound[0] ? bound[0] : action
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

/** The first help key that can be pressed while typing: not a plain character (`?` is text there). */
export function helpKeyIn(keymap: Keymap): string {
  const keys = keymap.bindings.toggle_help
  return keys.find((key) => key.includes("+") || /^f\d+$/.test(key)) ?? keys[0] ?? "ctrl+g"
}

/** The which-key footer: what the keys do in the focused pane. */
export function drawFooter(frame: Frame, rect: Rect, state: TuiState, keymap: Keymap): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const t = state.i18n.t
  const room = box.columns - (state.notice === "" ? 0 : widthOf(state.notice) + 3)
  const hint = (action: ActionId, label: string): Hint => [action, t(label)]
  let line: string
  if (state.mode === "help") line = t("footer.helpClose")
  else if (state.mode === "confirm") line = t("footer.confirm")
  else if (state.mode === "health") line = t("footer.health")
  else if (state.mode === "auth") line = state.auth.confirmLogout ? t("dialog.authLogoutKeys") : state.auth.info?.state === "linked" ? t("dialog.authLinkedKeys") : t("footer.auth")
  else if (state.mode === "filter") line = t("footer.filter")
  else if (state.pane === "composer" && state.emojiOpen) line = t("footer.emoji")
  else if (state.pane === "composer") {
    line = fitHints(
      [t("footer.send"), t("footer.newline"), t("footer.emojiHint"), ...hintParts(keymap, [hint("next_pane", "hint.pane")]), t("footer.back"), `${helpKeyIn(keymap)} ${t("hint.help")}`],
      room,
    )
  } else if (state.pane === "thread") {
    const picked = state.select.count
    const copyKey = keymap.bindings.copy_msgs[0] ?? "c"
    line = fitHints(
      [
        ...hintParts(keymap, [hint("down", "hint.move")]),
        `${copyKey} ${picked > 1 ? t("hint.copySelected", { count: picked }) : t("hint.copy")}`,
        `${keymap.bindings.extend_down[0] ?? "shift+down"} ${t("hint.extend")}`,
        ...hintParts(keymap, [
          hint("auth", "hint.auth"),
          hint("health", "hint.health"),
          hint("auto_compose", "hint.compose"),
          hint("copy_name", "hint.copyName"),
          hint("next_pane", "hint.pane"),
          hint("cancel", picked > 0 ? "hint.clear" : "hint.back"),
          hint("toggle_help", "hint.help"),
        ]),
      ],
      room,
    )
  } else {
    line = fitHints(
      hintParts(keymap, [
        hint("open", "hint.open"),
        hint("down", "hint.move"),
        hint("find", "hint.filter"),
        hint("auth", "hint.auth"),
        hint("health", "hint.health"),
        hint("auto_compose", "hint.compose"),
        hint("toggle_archived", "hint.archived"),
        hint("copy_name", "hint.copyName"),
        hint("mark_read", "hint.read"),
        hint("next_unread", "hint.unread"),
        hint("next_pane", "hint.pane"),
        hint("quit", "hint.quit"),
        hint("toggle_help", "hint.help"),
      ]),
      room,
    )
  }
  if (state.notice !== "") line = `${state.notice} · ${line}`
  text(frame, box.x, box.y, truncate(line, box.columns), theme.muted, rect)
}

/** The lines of the help dialog: every binding and what it does. */
export function helpLines(keymap: Keymap, t: Translate = defaultI18n.t): string[] {
  const keys = keymap.help().map((entry) => {
    const keys = entry.keys.join(", ")
    return `${keys.padEnd(18)} ${t(`action.${entry.action}`)}`
  })
  return [...keys, "", t("help.emoji"), t("help.nativeEmoji")]
}
