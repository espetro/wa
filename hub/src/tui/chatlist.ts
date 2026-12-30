// The chat list layout: grouped into sections (the default) or flat.
//
// Pure functions, like model.ts: no I/O, so they compile statically and are
// easy to test. The TUI owns the state; this module only decides what a row
// of the list is.

import type { ChatView } from "./model.ts"
import type { WaConfig } from "../config.ts"

/** How the chat list is arranged. */
export type ChatListLayout = "flat" | "grouped"

/** The chat list configuration, as it appears in the config file. */
export interface ChatListConfig {
  /** The layout the list uses. */
  layout: ChatListLayout
  /** How many pinned chats get their own section. */
  pinnedMax: number
  /** The ids of the folded sections. */
  collapsed: readonly string[]
  /** Whether an unread chat's `[n]` count shows at the right edge. */
  unreadCount: boolean
}

/** The configuration the TUI falls back to. */
export const DEFAULT_CHAT_LIST: ChatListConfig = {
  layout: "grouped",
  pinnedMax: 3,
  collapsed: [],
  unreadCount: true,
}

/** The configuration read from the config file; a missing or wrong value means the default. */
export function readChatListConfig(config: WaConfig): ChatListConfig {
  const raw = config.list ?? {}
  const layout: ChatListLayout = raw.layout === "flat" ? "flat" : "grouped"
  const pinnedMax = typeof raw.pinnedMax === "number" && Number.isFinite(raw.pinnedMax)
    ? Math.max(0, Math.floor(raw.pinnedMax))
    : DEFAULT_CHAT_LIST.pinnedMax
  const collapsed = Array.isArray(raw.collapsed)
    ? raw.collapsed.filter((id): id is string => typeof id === "string")
    : []
  const unreadCount = typeof raw.unreadCount === "boolean" ? raw.unreadCount : DEFAULT_CHAT_LIST.unreadCount
  return { layout, pinnedMax, collapsed, unreadCount }
}

/** The kinds of section the grouped layout has. */
export type SectionKind = "pinned" | "community" | "groups" | "chats" | "archived"

/** One section of the grouped chat list. */
export interface ChatSection {
  /** The id of the section: "pinned", "chats" or "community:<jid>". */
  id: string
  kind: SectionKind
  /** The community the section holds, for a "community" section. */
  communityJid: string
  /** Every chat of the section, folded ones included. */
  chats: ChatView[]
  /** Whether the section is folded: only its header shows. */
  collapsed: boolean
}

/** How a chat row hangs in the tree: top-level, or a community's child. */
export type TreeMark = "none" | "mid" | "last"

/** A row of the chat list: a section header or a chat. */
export type ChatRow =
  | { kind: "section"; section: ChatSection }
  | { kind: "chat"; chat: ChatView; tree: TreeMark }

/** The prefix that marks a section header's value, so it can never be a chat id. */
export const SECTION_PREFIX = "§"

/** The Listbox value of a section header. */
export function sectionValue(id: string): string {
  return `${SECTION_PREFIX}${id}${SECTION_PREFIX}`
}

/** The section id of a header value, or null when the value is a chat. */
export function sectionIdOf(value: string): string | null {
  if (!value.startsWith(SECTION_PREFIX) || !value.endsWith(SECTION_PREFIX)) return null
  return value.slice(SECTION_PREFIX.length, -SECTION_PREFIX.length)
}

/**
 * The sections of a chat list.
 *
 * The pinned chats come first, at most `pinnedMax` of them; the rest of the
 * pinned ones fall back into the chats section. Every community gets a
 * section of its own, and everything else lands in the chats section.
 * Archived chats sit out of all of it in an archived section at the bottom:
 * archiving is a property of the chat, so the section is always there to
 * receive them and never a mode the user has to switch into.
 */
export function buildChatSections(
  chats: readonly ChatView[],
  opts: { pinnedMax: number; collapsed: readonly string[] },
): ChatSection[] {
  const collapsed = new Set(opts.collapsed)
  const archived: ChatView[] = []
  const active: ChatView[] = []
  for (const chat of chats) {
    if (chat.archived) archived.push(chat)
    else active.push(chat)
  }
  const pinned: ChatView[] = []
  const rest: ChatView[] = []
  for (const chat of active) {
    if (chat.pinned && pinned.length < opts.pinnedMax) pinned.push(chat)
    else rest.push(chat)
  }

  const byCommunity = new Map<string, ChatView[]>()
  for (const chat of rest) {
    if (!chat.communityJid) continue
    const group = byCommunity.get(chat.communityJid)
    if (group) group.push(chat)
    else byCommunity.set(chat.communityJid, [chat])
  }

  const sections: ChatSection[] = []
  if (pinned.length > 0) {
    sections.push({ id: "pinned", kind: "pinned", communityJid: "", chats: pinned, collapsed: collapsed.has("pinned") })
  }
  for (const [jid, group] of byCommunity) {
    const id = `community:${jid}`
    sections.push({ id, kind: "community", communityJid: jid, chats: group, collapsed: collapsed.has(id) })
  }
  const loose = rest.filter((chat) => !chat.communityJid)
  const groups = loose.filter((chat) => chat.group)
  const ones = loose.filter((chat) => !chat.group)
  if (groups.length > 0) {
    sections.push({ id: "groups", kind: "groups", communityJid: "", chats: groups, collapsed: collapsed.has("groups") })
  }
  if (ones.length > 0) {
    sections.push({ id: "chats", kind: "chats", communityJid: "", chats: ones, collapsed: collapsed.has("chats") })
  }
  if (archived.length > 0) {
    sections.push({ id: "archived", kind: "archived", communityJid: "", chats: archived, collapsed: collapsed.has("archived") })
  }
  return sections
}

/**
 * The rows of the chat list.
 *
 * A flat list has one row per chat. A grouped list has a header row per
 * section, and the chats of a folded section do not show.
 */
export function chatRows(sections: ChatSection[], layout: ChatListLayout): ChatRow[] {
  if (layout === "flat") {
    const rows: ChatRow[] = []
    for (const section of sections) {
      for (const chat of section.chats) rows.push({ kind: "chat", chat, tree: "none" })
    }
    return rows
  }
  const rows: ChatRow[] = []
  for (const section of sections) {
    rows.push({ kind: "section", section })
    if (section.collapsed) continue
    // A community's chats hang under its header as a tree: every child but
    // the last gets ├─, the last └─.
    const tree = section.kind === "community"
    section.chats.forEach((chat, index) => {
      const mark: TreeMark = !tree ? "none" : index === section.chats.length - 1 ? "last" : "mid"
      rows.push({ kind: "chat", chat, tree: mark })
    })
  }
  return rows
}

/** The header of a section, in the locale of the caller. */
export function sectionTitle(
  section: ChatSection,
  t: (key: string, values?: Record<string, string | number>) => string,
  communityNames: ReadonlyMap<string, string>,
): string {
  if (section.kind === "pinned") return t("list.sectionPinned")
  if (section.kind === "community") {
    const name = communityNames.get(section.communityJid) ?? ""
    return t("list.sectionCommunity", { name })
  }
  if (section.kind === "groups") return t("list.sectionGroups")
  if (section.kind === "archived") return t("list.sectionArchived")
  return t("list.sectionChats")
}
