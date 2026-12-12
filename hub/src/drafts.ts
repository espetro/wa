// Agent drafts: one pending draft per (chat, agent). Agents can write them; only a human approves.

import { type ChatRef, type Profile, canDraft } from "./profile.ts"

export type DraftState = "pending" | "sent" | "discarded" | "stale" | "expired"

export interface Draft {
  id: string
  chat: ChatRef
  agent: string
  text: string
  replyTo?: string
  note?: string
  state: DraftState
  revision: number
  createdAt: number // unix seconds
  updatedAt: number
  history: { text: string; at: number }[]
}

export type DraftEvent =
  | { type: "draft.put"; draft: Draft }
  | { type: "draft.approved"; draft: Draft; finalText: string; edited: boolean }
  | { type: "draft.discarded"; draft: Draft }
  | { type: "draft.stale"; draft: Draft }
  | { type: "draft.expired"; draft: Draft }

export class DraftDenied extends Error {}

export interface DraftStoreOptions {
  ttlSeconds?: number
  now?: () => number
  emit?: (e: DraftEvent) => void
}

export class DraftStore {
  private drafts = new Map<string, Draft>() // key: chat.id + "\0" + agent
  private seq = 0
  private ttl: number
  private now: () => number
  private emit: (e: DraftEvent) => void

  constructor(opts: DraftStoreOptions = {}) {
    this.ttl = opts.ttlSeconds ?? 24 * 3600
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    this.emit = opts.emit ?? (() => {})
  }

  private key(chat: ChatRef, agent: string) {
    return `${chat.id}\0${agent}`
  }

  /** Agent-facing. Requires the profile's draft scope. Replaces the agent's pending draft in that chat. */
  put(profile: Profile, chat: ChatRef, agent: string, text: string, extra: { replyTo?: string; note?: string } = {}): Draft {
    if (!canDraft(profile, chat)) throw new DraftDenied(`profile ${profile.name} may not draft in ${chat.name}`)
    if (!text.trim()) throw new DraftDenied("empty draft")
    const k = this.key(chat, agent)
    const t = this.now()
    const prev = this.drafts.get(k)
    const d: Draft =
      prev && prev.state === "pending"
        ? { ...prev, text, ...extra, revision: prev.revision + 1, updatedAt: t, history: [...prev.history, { text: prev.text, at: prev.updatedAt }] }
        : { id: `d${++this.seq}`, chat, agent, text, ...extra, state: "pending", revision: 1, createdAt: t, updatedAt: t, history: [] }
    this.drafts.set(k, d)
    this.emit({ type: "draft.put", draft: d })
    return d
  }

  /** Human-facing. Marks the draft sent with the final text; the caller then performs the real send via SendGuard. */
  approve(id: string, finalText?: string): { draft: Draft; text: string } {
    const d = this.byId(id)
    if (d.state !== "pending") throw new DraftDenied(`draft ${id} is ${d.state}`)
    const text = finalText ?? d.text
    const sent: Draft = { ...d, state: "sent", updatedAt: this.now() }
    this.drafts.set(this.key(d.chat, d.agent), sent)
    this.emit({ type: "draft.approved", draft: sent, finalText: text, edited: text !== d.text })
    return { draft: sent, text }
  }

  discard(id: string): Draft {
    const d = this.byId(id)
    const x: Draft = { ...d, state: "discarded", updatedAt: this.now() }
    this.drafts.set(this.key(d.chat, d.agent), x)
    this.emit({ type: "draft.discarded", draft: x })
    return x
  }

  /** Call when a new incoming message lands in a chat: pending drafts there become stale. */
  onIncoming(chatId: string): void {
    for (const [k, d] of this.drafts) {
      if (d.chat.id === chatId && d.state === "pending") {
        const s: Draft = { ...d, state: "stale", updatedAt: this.now() }
        this.drafts.set(k, s)
        this.emit({ type: "draft.stale", draft: s })
      }
    }
  }

  sweep(): void {
    const t = this.now()
    for (const [k, d] of this.drafts) {
      if (d.state === "pending" && t - d.updatedAt > this.ttl) {
        const e: Draft = { ...d, state: "expired", updatedAt: t }
        this.drafts.set(k, e)
        this.emit({ type: "draft.expired", draft: e })
      }
    }
  }

  pending(chatId?: string): Draft[] {
    return [...this.drafts.values()].filter((d) => d.state === "pending" && (!chatId || d.chat.id === chatId))
  }

  /** Every draft in any state (latest per chat+agent). */
  all(chatId?: string): Draft[] {
    return [...this.drafts.values()].filter((d) => !chatId || d.chat.id === chatId)
  }

  private byId(id: string): Draft {
    for (const d of this.drafts.values()) if (d.id === id) return d
    throw new DraftDenied(`unknown draft ${id}`)
  }
}
