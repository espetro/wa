// The TUI's drawing. Every color here comes from the theme's roles, which are
// ANSI palette indexes and the terminal's default fg/bg: no RGB anywhere.

import { type Frame, type Rect, type StyleInput, type Theme, mergeStyles, text, truncate, widthOf, wrap } from "tui"
import { type I18n, type Translate, createI18n } from "./i18n/index.ts"
import { type ActionId, type Keymap } from "./keymap.ts"
import { type ChatView, type MessageView, dayKey, fmtDay, fmtTime } from "./model.ts"
import { type ChatRow, type ChatSection, type TreeMark, sectionTitle } from "./chatlist.ts"
import { ICON_CHAT, ICON_COMMUNITY, ICON_GROUP, ICON_UNREAD } from "./icons.ts"
import { waVersion } from "../version.ts"
import type { TuiState } from "./main.ts"
import { type HealthTone, healthLabel } from "./health-view.ts"
import { restyle } from "./style.ts"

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
  const count = t("status.chats", { count: state.chats.length })
  x = text(frame, x, box.y, `  ${count}`, theme.muted, rect)
  if (state.selectedChat) {
    const chat = state.chats.find((item) => item.id === state.selectedChat)
    const name = chat ? chat.name : state.selectedChat
    x = text(frame, x, box.y, `  ${name}`, theme.info, rect)
  }
  // Queue badge: a small Q:n indicator when there are pending messages. The
  // number is plain text, not a counted noun: the badge is a marker, not a
  // sentence, so it does not pluralize.
  const queueCount = state.queue.filter((item) => item.state === "queued" || item.state === "sending").length
  if (queueCount > 0 && box.columns > 4 + 5) {
    const badge = `${t("status.queueBadge")}:${queueCount}`
    const badgeWidth = widthOf(badge)
    if (box.columns > badgeWidth + 1) {
      text(frame, box.x + box.columns - badgeWidth, box.y, badge, theme.muted, rect)
    }
  }
}

/**
 * The one-line label of a chat in the list: kind marker, name, and the unread
 * badge or last time at the right edge. Listbox draws labels as plain text, so
 * every cue has to be a character here.
 *
 * A pinned chat carries no marker of its own: it sits in the Pinned section,
 * and the section says it already.
 */
export function chatLabel(chat: ChatView, columns: number, unreadCount = true): string {
  const kind = chat.communityJid !== "" ? ICON_COMMUNITY : chat.group ? ICON_GROUP : ICON_CHAT
  const tail = chat.unread > 0 ? `${ICON_UNREAD} ${unreadCount ? `[${chat.unread > 99 ? "99+" : chat.unread}]` : fmtTime(chat.lastTime)}` : fmtTime(chat.lastTime)
  const left = `${kind} ${chat.name}`
  const budget = Math.max(1, columns - widthOf(tail) - 1)
  const line = truncate(left, budget)
  const pad = Math.max(1, columns - widthOf(line) - widthOf(tail))
  return `${line}${" ".repeat(pad)}${tail}`
}

/** What `drawChatListRow` needs beyond the row itself. */
export interface ChatListRowOptions {
  /** The row is the highlighted one: it draws as a solid bar. */
  highlighted: boolean
  /** The unread `[n]` count shows; the status dot shows either way. */
  unreadCount: boolean
  /** Community jid to name, for community section headers. */
  communityNames: ReadonlyMap<string, string>
}

const TREE_PREFIX: Record<TreeMark, string> = { none: "", mid: "  ├─ ", last: "  └─ " }

/**
 * One row of the chat list, drawn segment by segment so the parts can carry
 * their own styles: the green unread dot, the bold name of an unread chat,
 * the dim tail.
 *
 * The layout is WhatsApp's: an optional tree branch, the kind glyph
 * (`@` chat, `#` group, `⌘` community), the name, and at the right edge the
 * thin unread dot, the unread count or the last time. A community's children
 * hang under its header on `├─`/`└─` branches; every row pads to the edge so
 * nothing ghosts.
 */
export function drawChatListRow(
  frame: Frame,
  rect: Rect,
  row: ChatRow,
  t: Translate,
  opts: ChatListRowOptions,
): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const here = opts.highlighted
  // The highlight is a solid bar: every segment of the row draws in the
  // theme's highlight, the terminal's own fg/bg swapped, so the whole line
  // inverts, text included.
  const lift = (style: StyleInput | undefined): StyleInput | undefined => (here ? theme.highlight : style)
  const pad = (from: number) => {
    const width = box.x + box.columns - from
    if (width > 0) text(frame, from, box.y, " ".repeat(width), lift({}), rect)
  }
  let x = box.x

  if (row.kind === "section") {
    const section = row.section
    const community = section.kind === "community"
    const name = community ? (opts.communityNames.get(section.communityJid) ?? "") : ""
    const title = community && name !== "" ? `${ICON_COMMUNITY} ${name}` : sectionTitle(section, t, opts.communityNames)
    const marker = section.collapsed ? "▸" : "▾"
    const headerStyle: StyleInput = community ? { bold: true } : theme.muted
    x = text(frame, x, box.y, `${marker} `, lift(headerStyle), rect)
    x = text(frame, x, box.y, truncate(title, Math.max(1, box.columns - widthOf(marker) - 2)), lift(headerStyle), rect)
    pad(x)
    return
  }

  const chat = row.chat
  const unread = chat.unread > 0
  // The tree branch a community's child hangs on; top-level rows have none.
  x = text(frame, x, box.y, TREE_PREFIX[row.tree], lift(theme.muted), rect)
  // The kind glyph and the name. An unread name is bold, like WhatsApp's.
  const kind = chat.communityJid !== "" ? ICON_COMMUNITY : chat.group ? ICON_GROUP : ICON_CHAT
  x = text(frame, x, box.y, `${kind} `, lift(theme.info), rect)
  const tail = unread && opts.unreadCount ? `[${chat.unread > 99 ? "99+" : chat.unread}]` : fmtTime(chat.lastTime)
  // An unread chat carries the thin status dot before its count or time.
  const dot = unread ? `${ICON_UNREAD} ` : ""
  const tailWidth = widthOf(dot) + widthOf(tail)
  const nameBudget = Math.max(1, box.columns - (x - box.x) - tailWidth - 1)
  x = text(frame, x, box.y, truncate(chat.name, nameBudget), lift(unread ? { bold: true } : {}), rect)
  // The tail sits at the right edge; the gap between name and tail is padding.
  const tailX = box.x + box.columns - tailWidth - 1
  if (tailX > x) {
    text(frame, x, box.y, " ".repeat(tailX - x), lift({}), rect)
    x = tailX
  }
  if (unread) {
    x = text(frame, x, box.y, ICON_UNREAD, lift(theme.success), rect)
    x = text(frame, x, box.y, " ", lift({}), rect)
  }
  x = text(frame, x, box.y, tail, lift(theme.muted), rect)
  pad(x)
}

/**
 * The pinned copy of a section header: the same title on the theme's
 * selection background, drawn at the top of the list while the section's own
 * header row has scrolled out of view, so the section stays visible.
 */
export function drawChatSectionSticky(
  frame: Frame,
  rect: Rect,
  section: ChatSection,
  t: Translate,
  communityNames: ReadonlyMap<string, string>,
): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const style = mergeStyles(theme.selection, theme.heading)
  const community = section.kind === "community"
  const name = community ? (communityNames.get(section.communityJid) ?? "") : ""
  const title = community && name !== "" ? `${ICON_COMMUNITY} ${name}` : sectionTitle(section, t, communityNames)
  const marker = section.collapsed ? "▸" : "▾"
  const label = truncate(`${marker} ${title}`, Math.max(1, box.columns - 1))
  const used = widthOf(label)
  text(frame, box.x, box.y, label, style, rect)
  if (used < box.columns) text(frame, box.x + used, box.y, " ".repeat(box.columns - used), style, rect)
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
    const body = msg.revoked ? t("transcript.deleted") : msg.text === "" && msg.hasMedia ? t("transcript.media") : msg.text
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
  const body = msg.revoked ? t("transcript.deleted") : msg.text === "" && msg.hasMedia ? t("transcript.media") : msg.text
  return `[${stamp}] ${who}: ${body}`
}

/** The text of the message a message replies to, when it is in view. */
function findQuoted(list: MessageView[], msg: MessageView, t: Translate): string {
  if (!msg.replyTo) return ""
  for (const other of list) {
    if (other.id === msg.replyTo) {
      const quoted = other.revoked ? t("transcript.deleted") : other.text.replace(/\s+/g, " ")
      return `${other.senderName || other.sender}: ${quoted}`
    }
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
        text(frame, box.x + 2, y, row.text, marked ? restyle(theme.selected, { inverse: true }) : theme.selected, line)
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
  return restyle(theme.primary, { bold: true, inverse: true })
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
 * one, so the way to the command center is always on screen. Returns the parts that fit.
 */
export function fitHintParts(parts: readonly string[], columns: number, separator = " · "): string[] {
  const list = [...parts]
  const last = list.length > 1 ? list.pop() : undefined
  while (list.length > 0) {
    const line = [...list, ...(last ? [last] : [])].join(separator)
    if (widthOf(line) <= columns) return [...list, ...(last ? [last] : [])]
    list.pop()
  }
  return last !== undefined ? [last] : []
}

export function fitHints(parts: readonly string[], columns: number, separator = " · "): string {
  return fitHintParts(parts, columns, separator).join(separator)
}

/** One run of footer text: `key` marks the shortcut itself, drawn in the accent color. */
interface FooterSeg {
  text: string
  key: boolean
}

/**
 * Turns fitted hint parts ("ctrl+k commands") into styled runs: the shortcut
 * in the accent color, its label muted, parts joined by a muted separator.
 */
function hintSegments(parts: readonly string[]): FooterSeg[] {
  const segs: FooterSeg[] = []
  parts.forEach((part, index) => {
    if (index > 0) segs.push({ text: " · ", key: false })
    const space = part.indexOf(" ")
    if (space > 0) {
      segs.push({ text: part.slice(0, space), key: true })
      segs.push({ text: part.slice(space), key: false })
    } else {
      segs.push({ text: part, key: false })
    }
  })
  return segs
}

/** The messages R and D may act on: the selection, or the cursor when nothing is selected. */
function footerTargetMessages(state: TuiState): MessageView[] {
  const list = state.messages[state.selectedChat] ?? []
  const ids = new Set(state.select.marked)
  if (state.select.anchor !== "") {
    const anchor = list.findIndex((message) => message.id === state.select.anchor)
    const cursor = list.findIndex((message) => message.id === state.select.cursor)
    if (anchor >= 0 && cursor >= 0) {
      for (let index = Math.min(anchor, cursor); index <= Math.max(anchor, cursor); index++) {
        const id = list[index]?.id
        if (id !== undefined) ids.add(id)
      }
    }
  }
  if (ids.size === 0 && state.select.cursor !== "") ids.add(state.select.cursor)
  return list.filter((message) => ids.has(message.id) && !message.revoked && !message.id.startsWith("local-"))
}

/**
 * The footer: the hints of the focused pane centered over the width, the
 * shortcuts color-coded, and the version and the last update on the right.
 *
 * The footer is hidden in a narrow terminal, where there is no room for both
 * the hints and the version.
 */
export function drawFooter(frame: Frame, rect: Rect, state: TuiState, keymap: Keymap): void {
  const theme = frame.theme
  const box = boxOf(rect)
  const t = state.i18n.t
  // Hidden below 64 columns: there is no room for the hints and the version.
  if (box.columns < 64) return
  const hint = (action: ActionId, label: string): Hint => [action, t(label)]
  // Movement is a pair of keys, so the hint names both: "up/down move".
  const moveHint = `${keymap.bindings.up[0] ?? "up"}/${keymap.bindings.down[0] ?? "down"} ${t("hint.move")}`
  // The right side: when the client last moved, and which build this is. The
  // hints are fitted to the room left of it, not the whole footer width.
  const rightParts: string[] = []
  if (state.health && state.health.lastConnected) {
    const lastAt = state.health.lastConnected
    const now = state.now
    const sameDay = dayKey(lastAt) === dayKey(now)
    const when = sameDay
      ? fmtTime(lastAt)
      : `${fmtDay(lastAt, now, { today: t("transcript.today"), yesterday: t("transcript.yesterday"), date: state.i18n.date })} ${fmtTime(lastAt)}`
    rightParts.push(t("status.lastUpdated", { when }))
  }
  rightParts.push(`wa ${waVersion()}`)
  const right = rightParts.join("  ")
  const rightWidth = widthOf(right)
  const room = box.columns - rightWidth - 2
  let parts: string[]
  // Mode lines are prose, not key hints: they stay one muted run. Pane lines
  // are "key label" parts and get the color-coded shortcut treatment.
  let keyed = true
  if (state.mode === "commandCenter") { parts = [t("footer.commandCenter")]; keyed = false }
  else if (state.mode === "confirm") { parts = [t("footer.confirm")]; keyed = false }
  else if (state.mode === "delete") { parts = [t("footer.delete")]; keyed = false }
  else if (state.mode === "health") { parts = [t("footer.health")]; keyed = false }
  else if (state.mode === "auth") { parts = [state.auth.confirmLogout ? t("dialog.authLogoutKeys") : state.auth.info?.state === "linked" ? t("dialog.authLinkedKeys") : t("footer.auth")]; keyed = false }
  else if (state.mode === "filter") { parts = [t("footer.filter")]; keyed = false }
  else if (state.pane === "composer" && state.emojiOpen) { parts = [t("footer.emoji")]; keyed = false }
  else if (state.pane === "composer") {
    parts = fitHintParts(
      [t("footer.send"), ...(state.reply ? [t("footer.cancelReply")] : []), t("footer.emojiHint"), ...hintParts(keymap, [hint("next_pane", "hint.pane")])],
      room,
    )
  } else if (state.pane === "thread") {
    const picked = state.select.count
    const copyKey = keymap.bindings.copy_msgs[0] ?? "ctrl+c"
    const targets = footerTargetMessages(state)
    const replyKey = keymap.bindings.reply_msg[0] ?? "R"
    const deleteKey = keymap.bindings.delete_msg[0] ?? "D"
    parts = fitHintParts(
      [
        moveHint,
        ...(targets.length === 1 ? [`${replyKey} ${t("hint.reply")}`] : []),
        ...(targets.length > 0 ? [`${deleteKey} ${targets.length > 1 ? t("hint.deleteSelected", { count: targets.length }) : t("hint.delete")}`] : []),
        `${copyKey} ${picked > 1 ? t("hint.copySelected", { count: picked }) : t("hint.copy")}`,
        `${keymap.bindings.extend_down[0] ?? "shift+down"} ${t("hint.extend")}`,
        ...hintParts(keymap, [
          hint("copy_name", "hint.copyName"),
          hint("next_pane", "hint.pane"),
          hint("command_center", "hint.palette"),
        ]),
      ],
      room,
    )
  } else {
    parts = fitHintParts(
      [
        ...hintParts(keymap, [
          hint("open", "hint.open"),
          hint("find", "hint.filter"),
        ]),
        moveHint,
        ...hintParts(keymap, [
          hint("next_pane", "hint.pane"),
          hint("command_center", "hint.palette"),
        ]),
      ],
      room,
    )
  }
  const notice = state.notice !== "" ? `${state.notice} · ` : ""
  const segs: FooterSeg[] = notice !== "" ? [{ text: notice, key: false }] : []
  segs.push(...(keyed ? hintSegments(parts) : [{ text: parts.join(" · "), key: false }]))
  const total = segs.reduce((sum, seg) => sum + widthOf(seg.text), 0)
  // A notice can push the line past the fitted room: fall back to one muted,
  // truncated run rather than draw under the version block.
  if (total === 0 || room <= 8 || total > room) {
    text(frame, box.x, box.y, truncate(notice + parts.join(" · "), Math.max(0, room)), theme.muted, rect)
  } else {
    // Centered on the footer, but never under the right-side version block.
    const centered = box.x + Math.floor((box.columns - total) / 2)
    const x = Math.max(box.x, Math.min(centered, box.x + Math.max(0, room - total)))
    let cx = x
    for (const seg of segs) {
      text(frame, cx, box.y, seg.text, seg.key ? theme.primary : theme.muted, rect)
      cx += widthOf(seg.text)
    }
  }
  text(frame, box.x + box.columns - rightWidth, box.y, right, theme.muted, rect)
}
