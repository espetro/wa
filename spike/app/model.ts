/** One row of the daemon's `chats` result, normalized for the view. */
export interface Chat {
  /** Chat JID, e.g. 9198…@s.whatsapp.net. */
  id: string
  name: string
  group: boolean
  unread: number
  mentioned: boolean
  pinned: boolean
  archived: boolean
  /** Unix seconds of the last activity. */
  lastTime: number
  preview: string
  /** A pending agent draft exists for this chat. */
  draft: boolean
}

export interface Status {
  connected: boolean
  sendAllowed: boolean
}

interface RawChat {
  chat?: unknown
  name?: unknown
  group?: unknown
  unread?: unknown
  mentioned?: unknown
  pinned?: unknown
  archived?: unknown
  last_time?: unknown
  preview?: unknown
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function bool(value: unknown): boolean {
  return value === true
}

/** Normalizes the daemon's `chats` payload; `drafts` is the set of chat ids with a pending draft. */
export function normalizeChats(raw: unknown, drafts: ReadonlySet<string> = new Set()): Chat[] {
  if (!Array.isArray(raw)) {
    return []
  }
  const chats: Chat[] = []
  for (const item of raw as RawChat[]) {
    if (typeof item !== "object" || item === null) {
      continue
    }
    const id = str(item.chat)
    if (!id) {
      continue
    }
    chats.push({
      id,
      name: str(item.name, id),
      group: bool(item.group),
      unread: num(item.unread),
      mentioned: bool(item.mentioned),
      pinned: bool(item.pinned),
      archived: bool(item.archived),
      lastTime: num(item.last_time),
      preview: str(item.preview),
      draft: drafts.has(id),
    })
  }
  // Pinned first, stable within each group so the daemon's recency order survives.
  return chats
    .map((chat, index) => ({ chat, index }))
    .sort((a, b) => Number(b.chat.pinned) - Number(a.chat.pinned) || a.index - b.index)
    .map(({ chat }) => chat)
}

export function normalizeStatus(raw: unknown): Status {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>
  return { connected: bool(obj.connected), sendAllowed: bool(obj.send_allowed) }
}
