// Capability profiles: deny by default, Deno-style. Pure functions, no I/O.

export type Field = "text" | "time" | "sender" | "media" | "raw_ids"

export interface Profile {
  name: string
  readChats: string[] // globs on chat name or id; empty = no reads
  readWindowDays: number | null // null = unbounded
  readFields: Field[]
  draftChats: string[] // globs; empty = no drafts
  // Note: there is deliberately no `send`. Agents never get it.
}

export interface RawProfile {
  extends?: string
  read?: { chats?: string[]; window?: string; fields?: Field[] }
  draft?: { chats?: string[] }
}

const DAY_MS = 86_400_000

export function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${esc}$`, "i")
}

export function matchesAny(globs: string[], ...candidates: string[]): boolean {
  return globs.some((g) => {
    const re = globToRegExp(g)
    return candidates.some((c) => re.test(c))
  })
}

export function parseWindow(spec: string | undefined): number | null {
  if (!spec) return null
  const m = /^(\d+)d$/.exec(spec)
  if (!m) throw new Error(`bad window ${JSON.stringify(spec)}; use e.g. "30d"`)
  return Number(m[1])
}

/** Resolve a named profile from a raw config map. `extends` chains merge child over parent. */
export function resolveProfile(raw: Record<string, RawProfile>, name: string, seen: string[] = []): Profile {
  if (seen.includes(name)) throw new Error(`profile cycle: ${[...seen, name].join(" -> ")}`)
  const r = raw[name]
  if (!r) throw new Error(`unknown profile ${JSON.stringify(name)}`)
  const base: Profile = r.extends
    ? resolveProfile(raw, r.extends, [...seen, name])
    : { name, readChats: [], readWindowDays: null, readFields: ["time"], draftChats: [] }
  return {
    name,
    readChats: r.read?.chats ?? base.readChats,
    readWindowDays: r.read?.window !== undefined ? parseWindow(r.read.window) : base.readWindowDays,
    readFields: r.read?.fields ?? base.readFields,
    draftChats: r.draft?.chats ?? base.draftChats,
  }
}

export interface ChatRef {
  id: string
  name: string
}

export function canRead(p: Profile, chat: ChatRef): boolean {
  return matchesAny(p.readChats, chat.id, chat.name)
}

export function canDraft(p: Profile, chat: ChatRef): boolean {
  return matchesAny(p.draftChats, chat.id, chat.name)
}

export interface Message {
  id: string
  chat: ChatRef
  sender: string // jid or phone
  senderName?: string
  text: string
  time: number // unix seconds
  hasMedia?: boolean
  revoked?: boolean
}

export type AgentMessage = Partial<{ id: string; text: string; time: number; sender: string; media: boolean }>

/** Stable per-install alias for ids/phones so agents can correlate without seeing numbers. */
export function makeAliaser(secret: string): (value: string) => string {
  return (value) => {
    let h = 0x811c9dc5
    for (const ch of secret + "\0" + value) {
      h ^= ch.codePointAt(0)!
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return `p_${h.toString(16).padStart(8, "0")}`
  }
}

/** Apply read scope, window and field filtering. Returns null when the message must not be visible. */
export function projectMessage(
  p: Profile,
  m: Message,
  alias: (v: string) => string,
  nowSec: number,
): AgentMessage | null {
  if (!canRead(p, m.chat)) return null
  if (p.readWindowDays !== null && m.time < nowSec - (p.readWindowDays * DAY_MS) / 1000) return null
  const sender = p.readFields.includes("raw_ids") ? m.sender : (m.senderName ?? alias(m.sender))
  return {
    id: m.id,
    ...(p.readFields.includes("text") ? { text: m.revoked ? "message deleted" : m.text } : {}),
    ...(p.readFields.includes("time") ? { time: m.time } : {}),
    ...(p.readFields.includes("sender") ? { sender } : {}),
    ...(p.readFields.includes("media") ? { media: !!m.hasMedia && !m.revoked } : {}),
  }
}
