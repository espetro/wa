// Ports the hub depends on. Adapters implement them; the hub never imports an adapter directly.

import type { NetHealth } from "./health.ts"

export interface ChatSummary {
  chat: string // jid
  name: string
  group: boolean
  unread: number
  mentioned: boolean
  pinned: boolean
  archived: boolean
  lastTime: number // unix seconds
  preview: string
  /** The community this group belongs to, when it is in one. */
  communityJid?: string
}

export interface NetMessage {
  id: string
  chat: string
  chatName: string
  sender: string
  senderName?: string
  fromMe: boolean
  text: string
  time: number // unix seconds
  hasMedia: boolean
  replyTo?: string
  /** True when the message was revoked for everyone; text is kept for audit but clients render a tombstone. */
  revoked?: boolean
}

export type NetEvent =
  | { type: "message"; message: NetMessage }
  | { type: "mention"; message: NetMessage }
  | { type: "reaction"; chat: string; messageId: string; emoji: string; from: string }
  | { type: "messages_deleted"; chat: string; ids: string[]; mode: "me" | "everyone" }
  | { type: "connection"; connected: boolean }
  /** The chat list may have changed (app-state sync, manual sync); re-read it. */
  | { type: "chats" }

export interface NetworkCapabilities {
  send: boolean // false when the session is read-only
  reply: boolean
  markRead: boolean
}

/** The state of the network as the hub sees it. */
export interface NetworkStatus {
  connected: boolean
  capabilities: NetworkCapabilities
  /** True when WhatsApp logged this device out; wa never re-pairs on its own. */
  loggedOut?: boolean
  /** True when the session store holds a linked device. */
  paired?: boolean
}

/** One group in the directory, as the network knows it. */
export interface NetGroup {
  jid: string
  name: string
  topic: string
  owner: string
  createdAt: number
  updatedAt: number
  participantCount: number
  communityJid: string
  isCommunity: boolean
}

/** One member of a group, as the network knows it. */
export interface NetParticipant {
  group: string
  contact: string
  role: string
  addedAt: number
  name: string
}

/** One group and its members. */
export interface NetGroupInfo {
  group: NetGroup
  participants: NetParticipant[]
}

/** One community in the directory, as the network knows it. */
export interface NetCommunity {
  jid: string
  name: string
  owner: string
  createdAt: number
  groupCount: number
}

/** One group that belongs to a community. */
export interface NetCommunityGroup {
  community: string
  group: string
  name: string
}

/** One community and the groups that belong to it. */
export interface NetCommunityInfo {
  community: NetCommunity
  groups: NetCommunityGroup[]
}

/** WhatsApp (or any network). Implemented first by the whatsmeow sidecar adapter. */
export interface NetworkPort {
  readonly id: string // "wa"
  status(): Promise<NetworkStatus>
  /** Structured client health. Optional: adapters without it fall back to `status`. */
  health?(): Promise<NetHealth>
  chats(opts?: { limit?: number }): Promise<ChatSummary[]>
  messages(chat: string, opts?: { limit?: number; before?: string /* unix seconds as a string; the adapter drops non-numeric values */ }): Promise<NetMessage[]>
  search(query: string, opts?: { chat?: string; limit?: number }): Promise<NetMessage[]>
  send(chat: string, text: string, opts?: { replyTo?: string }): Promise<void>
  markRead(chat: string, read: boolean): Promise<void>
  /**
   * Archives or unarchives one chat.
   *
   * Optional: an adapter without it cannot archive, and the hub says so
   * instead of pretending the chat moved.
   */
  archiveChat?(chat: string, archive: boolean): Promise<void>
  /** Pins or unpins one chat through WhatsApp app state. Optional, like archiveChat. */
  pinChat?(chat: string, pinned: boolean): Promise<void>
  /** Deletes stored messages for this account or revokes them for everyone. Optional. */
  deleteMessages?(chat: string, ids: string[], mode: "me" | "everyone"): Promise<unknown>
  /** Asks the primary phone for recent conversations and their latest messages. Optional. */
  refresh?(opts?: { chats?: number; messagesPerChat?: number; wait?: boolean }): Promise<unknown>
  /** Asks the primary phone for messages older than the chat's local anchor. Optional. */
  backfill?(chat: string, opts?: { count?: number; wait?: boolean }): Promise<unknown>
  /**
   * The group directory.
   *
   * Optional: an adapter without it has no groups to show, and the hub says
   * so instead of pretending the list is empty.
   */
  groups?(opts?: { limit?: number }): Promise<NetGroup[]>
  /** One group and its members. Optional, like `groups`. */
  groupInfo?(chat: string): Promise<NetGroupInfo>
  /** The members of one group. Optional, like `groups`. */
  groupParticipants?(chat: string): Promise<NetParticipant[]>
  /** The community directory. Optional, like `groups`. */
  communities?(opts?: { limit?: number }): Promise<NetCommunity[]>
  /** One community and its groups. Optional, like `communities`. */
  communityInfo?(community: string): Promise<NetCommunityInfo>
  /**
   * Forces a resync of the account's app state against WhatsApp: pins,
   * archives, read marks, mutes and the group directory are refetched.
   * Optional: an adapter without it has no server-side state to refresh.
   */
  sync?(): Promise<unknown>
  /** Writes the metadata store to a directory. Optional. */
  snapshotExport?(opts: { out?: string }): Promise<unknown>
  /** Reads a snapshot directory into the metadata store. Optional. */
  snapshotImport?(opts: { dir?: string }): Promise<unknown>
  /**
   * The WhatsApp link state: `linked`, `unlinked` or `pairing`, with the
   * freshest QR code or pairing code while pairing runs. Optional: an
   * adapter without it cannot link or unlink, and the hub says so.
   */
  authState?(): Promise<unknown>
  /** Starts a pairing session (`qr` or `code` mode). Optional, like `authState`. */
  authLogin?(mode: "qr" | "code", phone?: string): Promise<unknown>
  /** Unlinks this device from WhatsApp. Optional, like `authState`. */
  authLogout?(): Promise<unknown>
  /** Async iterable of events; ends when the connection to the sidecar drops. */
  events(): AsyncIterable<NetEvent>
  close(): Promise<void>
}

export interface Clock {
  now(): number // unix seconds
}

export interface AuditEntry {
  ts: number
  actor: string // client or profile name
  action: string // "read" | "search" | "draft.put" | "send" | ...
  chatAlias?: string // aliased, never raw jid
  size?: number // bytes or count, never content
  allowed: boolean
  reason?: string
}

export interface AuditPort {
  record(e: AuditEntry): void
}
