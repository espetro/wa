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
}

export type NetEvent =
  | { type: "message"; message: NetMessage }
  | { type: "mention"; message: NetMessage }
  | { type: "reaction"; chat: string; messageId: string; emoji: string; from: string }
  | { type: "connection"; connected: boolean }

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
