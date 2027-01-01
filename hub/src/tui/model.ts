// The shapes the TUI draws, and how the hub's payloads become them.
// Pure functions: no I/O, so they compile statically and are easy to test.

export interface ChatView {
  id: string
  name: string
  group: boolean
  unread: number
  mentioned: boolean
  pinned: boolean
  archived: boolean
  lastTime: number
  preview: string
  /** A pending agent draft waits in this chat. */
  hasDraft: boolean
  /** The community this group belongs to, when it is in one. */
  communityJid: string
}

export interface MessageView {
  id: string
  chat: string
  chatName: string
  sender: string
  senderName: string
  fromMe: boolean
  text: string
  /** Unix seconds. */
  time: number
  replyTo: string
  hasMedia: boolean
  /** True when the message was revoked for everyone and should render as a tombstone. */
  revoked: boolean
}

export interface DraftView {
  id: string
  chatId: string
  chatName: string
  agent: string
  text: string
  state: string
  /** A new message arrived after the draft was written. */
  stale: boolean
}

/** A queued message from the hub's outbox. */
export interface QueueView {
  id: string
  chatId: string
  chatName: string
  text: string
  /** One of "queued", "sending", "sent", "failed", "cancelled". */
  state: "queued" | "sending" | "sent" | "failed" | "cancelled"
  /** Unix seconds; 0 means "as soon as possible". */
  sendAfter: number
  /** The queue label; the default label is "default". */
  label: string
  /** Unix seconds. When the message was queued. */
  createdAt: number
}

export function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

export function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function bool(value: unknown): boolean {
  return value === true || value === 1
}

export function rows(value: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (!Array.isArray(value)) return out
  const list: unknown[] = value
  for (const item of list) {
    if (item && typeof item === "object") out.push(item as Record<string, unknown>)
  }
  return out
}

/** A chat row, or null when the payload is not one. */
export function normalizeChat(raw: unknown): ChatView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.chat) || str(r.id)
  if (!id) return null
  return {
    id,
    name: str(r.name) || id,
    group: bool(r.group),
    unread: num(r.unread),
    mentioned: bool(r.mentioned),
    pinned: bool(r.pinned),
    archived: bool(r.archived),
    lastTime: num(r.lastTime !== undefined ? r.lastTime : r.last_time),
    preview: str(r.preview),
    hasDraft: false,
    communityJid: str(r.communityJid !== undefined ? r.communityJid : r.community_jid),
  }
}

/** A message row, or null when the payload is not one. */
export function normalizeMessage(raw: unknown): MessageView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const text = str(r.text)
  const id = str(r.id)
  if (!id && !text) return null
  return {
    id: id || `m${num(r.time)}`,
    chat: str(r.chat),
    chatName: str(r.chatName),
    sender: str(r.sender),
    senderName: str(r.senderName),
    fromMe: bool(r.fromMe),
    text,
    time: num(r.time),
    replyTo: str(r.replyTo !== undefined ? r.replyTo : r.reply_to),
    hasMedia: bool(r.hasMedia),
    revoked: bool(r.revoked),
  }
}

/** A draft, or null when the payload is not one. */
export function normalizeDraft(raw: unknown): DraftView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.id)
  if (!id) return null
  const chat = r.chat
  let chatId = ""
  let chatName = ""
  if (typeof chat === "string") {
    chatId = chat
  } else if (chat && typeof chat === "object") {
    const c = chat as Record<string, unknown>
    chatId = str(c.id)
    chatName = str(c.name)
  }
  const state = str(r.state, "pending")
  return {
    id,
    chatId,
    chatName,
    agent: str(r.agent, "agent"),
    text: str(r.text),
    state,
    stale: state === "stale",
  }
}

/** A queued message, or null when the payload is not one. */
export function normalizeQueue(raw: unknown): QueueView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.id)
  if (!id) return null
  const chat = r.chat
  let chatId = ""
  let chatName = ""
  if (typeof chat === "string") {
    chatId = chat
  } else if (chat && typeof chat === "object") {
    const c = chat as Record<string, unknown>
    chatId = str(c.id)
    chatName = str(c.name)
  }
  const state = str(r.state, "queued")
  return {
    id,
    chatId,
    chatName,
    text: str(r.text),
    state: state === "sending" || state === "sent" || state === "failed" || state === "cancelled"
      ? state
      : "queued",
    sendAfter: num(r.sendAfter),
    label: str(r.label, "default"),
    createdAt: num(r.createdAt),
  }
}

/** Pinned first, then by recency; the order is stable for equal times. */
export function sortChats(chats: ChatView[]): ChatView[] {
  return chats
    .map((chat, index) => ({ chat, index }))
    .sort((a, b) => {
      if (a.chat.pinned !== b.chat.pinned) return a.chat.pinned ? -1 : 1
      if (a.chat.lastTime !== b.chat.lastTime) return b.chat.lastTime - a.chat.lastTime
      return a.index - b.index
    })
    .map((entry) => entry.chat)
}

/**
 * A fuzzy score for a query against a name: the query's letters must appear in order.
 * The score grows for matches at the start and for runs of letters, so a tighter
 * match sorts first. -1 when the query does not match at all.
 */
export function fuzzyMatch(query: string, name: string): number {
  if (query === "") return 0
  const q = query.toLowerCase()
  const n = name.toLowerCase()
  let qi = 0
  let score = 0
  let last = -2
  for (let ni = 0; ni < n.length && qi < q.length; ni++) {
    if (n.charAt(ni) === q.charAt(qi)) {
      score += ni === 0 ? 12 : 0
      if (ni === last + 1) score += 6
      if (ni > 0 && name.charAt(ni - 1) === " ") score += 4
      last = ni
      qi++
    }
  }
  if (qi < q.length) return -1
  return score
}

/** The chats a query keeps, best match first; pinned chats keep their place on top. */
export function filterChats(chats: ChatView[], query: string): ChatView[] {
  if (query === "") return chats
  const scored: { chat: ChatView; score: number; index: number }[] = []
  chats.forEach((chat, index) => {
    const score = Math.max(fuzzyMatch(query, chat.name), fuzzyMatch(query, chat.id))
    if (score >= 0) scored.push({ chat, score, index })
  })
  scored.sort((a, b) => {
    if (a.chat.pinned !== b.chat.pinned) return a.chat.pinned ? -1 : 1
    if (a.score !== b.score) return b.score - a.score
    return a.index - b.index
  })
  return scored.map((entry) => entry.chat)
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** The wall clock time of a unix-seconds stamp, as HH:MM. */
export function fmtTime(seconds: number): string {
  const date = new Date(seconds * 1000)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** The day of a unix-seconds stamp, as YYYY-MM-DD, to tell days apart. */
export function dayKey(seconds: number): string {
  const date = new Date(seconds * 1000)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** The English date form, "3 Mar 2026". Other languages format dates in the i18n layer and pass `date`. */
function englishDate(date: Date): string {
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`
}

export interface DayLabels {
  today: string
  yesterday: string
  /** Formats an older day. The i18n layer supplies it; model code holds no locale logic. */
  date?: (date: Date) => string
}

/** The day of a unix-seconds stamp, as a heading: Today, Yesterday, or the date. */
export function fmtDay(seconds: number, now: number, labels: DayLabels = { today: "Today", yesterday: "Yesterday" }): string {
  const date = new Date(seconds * 1000)
  const today = new Date(now * 1000)
  const yesterday = new Date(now * 1000 - 86400000)
  const same = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  if (same(date, today)) return labels.today
  if (same(date, yesterday)) return labels.yesterday
  return (labels.date ?? englishDate)(date)
}
