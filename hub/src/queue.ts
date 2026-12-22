// The message queue: the outbox.
//
// A client that may read but not send is not a client that cannot write. It
// can queue a message, and the queue is durable: a person opening the TUI
// later finds it waiting and sends it. That is the shape an email outbox has,
// and it is what lets the CLI stay read-only without throwing work away.
//
// The queue lives in the hub, not in a client, for the same reason the drafts
// do: the queue is shared state. The CLI puts a message in it, the TUI shows
// it, and both agree on what is still waiting.
//
// A queued message carries the same fields a draft carries (chat, text,
// replyTo) plus the two a queue needs: when it should go out, and how many
// times it has been tried. The time is what makes scheduling a label on the
// same structure rather than a second store: a message with no time is "as
// soon as possible", and a message with a time is "not before then".
//
// The queue is persisted as one JSON file, written atomically, so a crash
// between two sends cannot lose a message the user believes is in the queue.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { type ChatRef } from "./profile.ts"

/** Where a queued message is in its life. */
export type QueueState = "queued" | "sending" | "sent" | "failed" | "cancelled"

/**
 * One queued message.
 *
 * The optional fields are `string | undefined` rather than optional
 * properties: every key is always present, so the native build and Node
 * enumerate the object in the same order and JSON.stringify skips the absent
 * ones.
 */
export interface QueueItem {
  /** The queue id, unique inside the queue file. */
  id: string
  chat: ChatRef
  /** The text of the message. */
  text: string
  /** The message this one replies to, when it is a reply. */
  replyTo: string | undefined
  /** A free-form note from whoever queued it. */
  note: string | undefined
  /** Who queued it: an account name, or `human`. */
  author: string
  /**
   * The queue it belongs to. One store, many queues: the label is what makes
   * a second queue without a second file, the way a mailbox folder works.
   */
  label: string
  /** Unix seconds. When the message may go out. 0 means "as soon as possible". */
  sendAfter: number
  /** The state of the message. */
  state: QueueState
  /** How many times a send was attempted. */
  attempts: number
  /** Unix seconds. When the message was queued. */
  createdAt: number
  /** Unix seconds. When the message last changed. */
  updatedAt: number
  /** The last error, when the state is `failed`. */
  error: string | undefined
}

/** The label a message gets when none is named. */
export const DEFAULT_LABEL = "default"

/**
 * The scheduling window, matching what WhatsApp itself allows.
 *
 * WhatsApp's own scheduled messages (announced 2026-11-25, rolling out
 * globally) accept a time between ten minutes and fourteen days out, and a
 * chat holds at most thirty pending scheduled messages. wa keeps the same
 * window so a message queued here can be handed to WhatsApp's own scheduling
 * later without changing its meaning.
 *
 * Sources: WhatsApp Help Center, "How to schedule a message"
 * (faq.whatsapp.com/26520821867570209) for the two-week horizon; The
 * Straits Times, 2026-11-26, for the thirty-per-chat cap.
 */
export const SCHEDULE_MIN_LEAD_S = 10 * 60
export const SCHEDULE_MAX_LEAD_S = 14 * 24 * 60 * 60
/** How many scheduled messages one chat may hold. */
export const SCHEDULE_PER_CHAT_LIMIT = 30

/** What happened to a queued message. */
export type QueueEvent =
  | { type: "queue.put"; item: QueueItem }
  | { type: "queue.sending"; item: QueueItem }
  | { type: "queue.sent"; item: QueueItem }
  | { type: "queue.failed"; item: QueueItem }
  | { type: "queue.cancelled"; item: QueueItem }

/** The queue file shape. */
interface QueueFile {
  version: number
  items: QueueItem[]
}

export class QueueDenied extends Error {}

export interface QueueStoreOptions {
  /** The file the queue is kept in. */
  path: string
  now?: () => number
  emit?: (e: QueueEvent) => void
}

/**
 * The outbox.
 *
 * The store owns the file: every change is written before the event goes
 * out, so a client that reacts to the event sees a file that already holds
 * the change.
 */
export class QueueStore {
  private path: string
  private now: () => number
  private emit: (e: QueueEvent) => void
  private items = new Map<string, QueueItem>()
  private seq = 0
  private loaded = false

  constructor(opts: QueueStoreOptions) {
    this.path = opts.path
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    this.emit = opts.emit ?? (() => {})
  }

  /** The queue file path. */
  get filePath(): string {
    return this.path
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"))
    } catch {
      return
    }
    if (!parsed || typeof parsed !== "object") return
    const file = parsed as Partial<QueueFile>
    const rows = Array.isArray(file.items) ? file.items : []
    for (const row of rows) {
      const item = normalizeItem(row)
      if (!item) continue
      this.items.set(item.id, item)
      const n = /^q(\d+)$/.exec(item.id)
      if (n) this.seq = Math.max(this.seq, Number(n[1]))
    }
  }

  private persist(): void {
    const file: QueueFile = { version: 1, items: [...this.items.values()] }
    const dir = dirname(this.path)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch {
      // best effort
    }
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 })
    renameSync(tmp, this.path)
  }

  /** Queues a message. */
  put(opts: {
    chat: ChatRef
    text: string
    author: string
    replyTo?: string
    note?: string
    sendAfter?: number
    label?: string
  }): QueueItem {
    this.load()
    const text = opts.text
    if (!text.trim()) throw new QueueDenied("empty message")
    const t = this.now()
    // Scheduling window enforcement, matching WhatsApp's limits. The window
    // is a lead time: how far in the future the message may be.
    if (opts.sendAfter !== undefined && opts.sendAfter > 0) {
      const lead = opts.sendAfter - t
      if (lead < SCHEDULE_MIN_LEAD_S) {
        throw new QueueDenied(`a scheduled message must be at least ${SCHEDULE_MIN_LEAD_S / 60} minutes out`)
      }
      if (lead > SCHEDULE_MAX_LEAD_S) {
        throw new QueueDenied(`a scheduled message can be at most ${SCHEDULE_MAX_LEAD_S / 86400} days out`)
      }
    }
    // Per-chat scheduled-message cap.
    if (opts.sendAfter !== undefined && opts.sendAfter > 0) {
      const chatId = opts.chat.id
      const existing = this.all().filter(
        (i) => i.chat.id === chatId && i.sendAfter > 0 && (i.state === "queued" || i.state === "failed"),
      ).length
      if (existing >= SCHEDULE_PER_CHAT_LIMIT) {
        throw new QueueDenied(`chat already has ${SCHEDULE_PER_CHAT_LIMIT} scheduled messages; delete one first`)
      }
    }
    const id = `q${++this.seq}`
    const item = makeItem(
      id,
      opts.chat,
      opts.text,
      opts.author,
      opts.replyTo,
      opts.note,
      opts.label,
      opts.sendAfter,
      t,
    )
    this.items.set(id, item)
    this.persist()
    this.emit({ type: "queue.put", item })
    return item
  }

  /** Every item, in the order it was queued. */
  all(): QueueItem[] {
    this.load()
    return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
  }

  /** The items that are still waiting, optionally in one label only. */
  pending(label?: string): QueueItem[] {
    return this.all().filter(
      (i) => (i.state === "queued" || i.state === "failed") && (label === undefined || i.label === label),
    )
  }

  /** The labels that hold at least one item. */
  labels(): string[] {
    const seen = new Set<string>()
    for (const item of this.all()) seen.add(item.label)
    return [...seen].sort()
  }

  /** How many items are waiting in one chat, scheduled ones included. */
  scheduledCount(chatId: string): number {
    return this.all().filter(
      (i) => i.chat.id === chatId && i.sendAfter > 0 && (i.state === "queued" || i.state === "failed"),
    ).length
  }

  /** One item by id, or null. */
  byId(id: string): QueueItem | null {
    this.load()
    return this.items.get(id) ?? null
  }

  /** Marks an item as being sent. */
  claim(id: string): QueueItem {
    const item = this.require(id)
    if (item.state !== "queued" && item.state !== "failed") {
      throw new QueueDenied(`message ${id} is ${item.state}`)
    }
    const next: QueueItem = {
      id: item.id,
      chat: item.chat,
      text: item.text,
      replyTo: item.replyTo,
      note: item.note,
      author: item.author,
      label: item.label,
      sendAfter: item.sendAfter,
      state: "sending",
      attempts: item.attempts + 1,
      createdAt: item.createdAt,
      updatedAt: this.now(),
      error: item.error,
    }
    this.items.set(id, next)
    this.persist()
    this.emit({ type: "queue.sending", item: next })
    return next
  }

  /** Marks an item as sent. */
  sent(id: string): QueueItem {
    const item = this.require(id)
    const next: QueueItem = {
      id: item.id,
      chat: item.chat,
      text: item.text,
      replyTo: item.replyTo,
      note: item.note,
      author: item.author,
      label: item.label,
      sendAfter: item.sendAfter,
      state: "sent",
      attempts: item.attempts,
      createdAt: item.createdAt,
      updatedAt: this.now(),
      error: item.error,
    }
    this.items.set(id, next)
    this.persist()
    this.emit({ type: "queue.sent", item: next })
    return next
  }

  /** Marks an item as failed, with the reason. */
  failed(id: string, error: string): QueueItem {
    const item = this.require(id)
    const next: QueueItem = {
      id: item.id,
      chat: item.chat,
      text: item.text,
      replyTo: item.replyTo,
      note: item.note,
      author: item.author,
      label: item.label,
      sendAfter: item.sendAfter,
      state: "failed",
      attempts: item.attempts,
      createdAt: item.createdAt,
      updatedAt: this.now(),
      error,
    }
    this.items.set(id, next)
    this.persist()
    this.emit({ type: "queue.failed", item: next })
    return next
  }

  /** Removes an item from the queue. */
  cancel(id: string): QueueItem {
    const item = this.require(id)
    const next: QueueItem = {
      id: item.id,
      chat: item.chat,
      text: item.text,
      replyTo: item.replyTo,
      note: item.note,
      author: item.author,
      label: item.label,
      sendAfter: item.sendAfter,
      state: "cancelled",
      attempts: item.attempts,
      createdAt: item.createdAt,
      updatedAt: this.now(),
      error: item.error,
    }
    this.items.set(id, next)
    this.persist()
    this.emit({ type: "queue.cancelled", item: next })
    return next
  }

  /** Removes an item for good. */
  remove(id: string): QueueItem {
    const item = this.require(id)
    this.items.delete(id)
    this.persist()
    return item
  }

  /** The items that may go out now, oldest first. */
  due(now: number = this.now()): QueueItem[] {
    return this.pending()
      .filter((i) => i.sendAfter === 0 || i.sendAfter <= now)
      .sort((a, b) => a.sendAfter - b.sendAfter || a.createdAt - b.createdAt)
  }

  private require(id: string): QueueItem {
    this.load()
    const item = this.items.get(id)
    if (!item) throw new QueueDenied(`unknown message ${id}`)
    return item
  }
}

function makeItem(
  id: string,
  chat: ChatRef,
  text: string,
  author: string,
  replyTo: string | undefined,
  note: string | undefined,
  label: string | undefined,
  sendAfter: number | undefined,
  t: number,
): QueueItem {
  // One literal, native key order. Optional keys are undefined when absent.
  // JSON.stringify omits undefined, so the wire and the file see no extra keys.
  const item: QueueItem = {
    id,
    chat,
    text,
    replyTo,
    note,
    author,
    label: label ?? DEFAULT_LABEL,
    sendAfter: sendAfter ?? 0,
    state: "queued",
    attempts: 0,
    createdAt: t,
    updatedAt: t,
    error: undefined,
  }
  return item
}

function normalizeItem(row: unknown): QueueItem | null {
  if (!row || typeof row !== "object") return null
  const r = row as Partial<QueueItem>
  if (typeof r.id !== "string" || r.id === "") return null
  if (!r.chat || typeof r.chat.id !== "string") return null
  if (typeof r.text !== "string" || r.text === "") return null
  const states: QueueState[] = ["queued", "sending", "sent", "failed", "cancelled"]
  const state = states.includes(r.state as QueueState) ? (r.state as QueueState) : "queued"
  // One literal, native key order. The absent optional keys are undefined
  // rather than missing, so the object has the same shape everywhere.
  const item: QueueItem = {
    id: r.id,
    chat: { id: r.chat.id, name: typeof r.chat.name === "string" ? r.chat.name : r.chat.id },
    text: r.text,
    replyTo: typeof r.replyTo === "string" ? r.replyTo : undefined,
    note: typeof r.note === "string" ? r.note : undefined,
    author: typeof r.author === "string" ? r.author : "human",
    label: typeof r.label === "string" ? r.label : DEFAULT_LABEL,
    sendAfter: typeof r.sendAfter === "number" ? r.sendAfter : 0,
    state,
    attempts: typeof r.attempts === "number" ? r.attempts : 0,
    createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
    updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    error: typeof r.error === "string" ? r.error : undefined,
  }
  return item
}

/** The queue file path: `<state dir>/queue.json`. */
export function queuePath(stateDir: string): string {
  return join(stateDir, "queue.json")
}
