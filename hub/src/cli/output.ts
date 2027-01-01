import { healthFromWire, renderHealthLines } from "../health.ts"
import type { AccountRow, AgentTokenRow } from "./account.ts"

// Output shaping: JSON lines when stdout is not a TTY (or --json), compact
// human text otherwise.

import { GENERIC_LOGGED_OUT_HINT, isLinkStateKind, linkHint, linkStateOfKind } from "../linkstate.ts"

export interface OutputOptions {
  json: boolean
  tty: boolean
}

export function jsonMode(opts: OutputOptions): boolean {
  return opts.json || !opts.tty
}

function write(line: string): void {
  process.stdout.write(line + "\n")
}

/** One JSON object per line, or the whole payload when it is not a list. */
export function emitJson(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) write(JSON.stringify(item))
  } else {
    write(JSON.stringify(value))
  }
}

function text(v: unknown): string {
  if (v === null || v === undefined) return ""
  if (typeof v === "string") return v
  return String(v)
}

function num(v: unknown): string {
  return typeof v === "number" ? String(v) : ""
}

function field(row: Record<string, unknown>, key: string): string {
  const v = row[key]
  if (v === undefined || v === null) return ""
  return text(v)
}

export function renderStatus(status: Record<string, unknown>): void {
  const health = healthFromWire(status)
  if (health) {
    for (const line of renderHealthLines(health)) write(line)
    return
  }
  // a hub without `health`: the legacy three lines
  write(`connected: ${status.connected ? "yes" : "no"}`)
  write(`send_allowed: ${status.send_allowed ? "yes" : "no"}`)
  write(`profile: ${text(status.profile)}`)
  // A logged-out device is not a transient glitch: wa never re-pairs on its
  // own, so the user has to unlink it and pair again.
  if (status.loggedOut === true || status.logged_out === true) {
    // The link state decides the wording: a device that was never linked is
    // not a device WhatsApp logged out, and there is nothing to unlink on
    // the phone. A hub that sends no link state keeps the old wording.
    const kind = isLinkStateKind(status.link_state) ? status.link_state : null
    if (kind === null) {
      write(GENERIC_LOGGED_OUT_HINT)
      return
    }
    const paired = status.paired === true ? true : status.paired === false ? false : null
    write(linkHint(linkStateOfKind(kind, { paired })))
    return
  }
  // "not connected" has three causes, and each one has its own repair.
  const sidecar = text(status.sidecar)
  if (sidecar !== "") write(`sidecar: ${sidecar}`)
  const reason = text(status.reason)
  if (reason !== "") write(`reason: ${reason}`)
  const action = text(status.action)
  if (action !== "") write(`next: ${action}`)
}

export function renderChats(chats: Record<string, unknown>[]): void {
  if (chats.length === 0) {
    write("no chats")
    return
  }
  for (const c of chats) {
    const bits: string[] = []
    const unread = num(c.unread)
    if (unread && unread !== "0") bits.push(`[${unread}]`)
    const group = c.group ? "group" : "dm"
    write(`${field(c, "name") || field(c, "chat")}  ${group}  ${bits.join(" ")}  ${field(c, "preview")}`.trimEnd())
  }
}

export function renderMessages(messages: Record<string, unknown>[]): void {
  if (messages.length === 0) {
    write("no messages")
    return
  }
  for (const m of messages) {
    const sender = field(m, "senderName") || field(m, "sender") || "?"
    const time = typeof m.time === "number" ? m.time : 0
    const when = time ? new Date(time * 1000).toISOString().replace("T", " ").slice(0, 16) : ""
    const media = m.hasMedia ? " [media]" : ""
    write(`${when} ${sender}: ${field(m, "text")}${media}`)
  }
}

export function renderDrafts(drafts: Record<string, unknown>[]): void {
  if (drafts.length === 0) {
    write("no drafts")
    return
  }
  for (const d of drafts) {
    const chat = d.chat && typeof d.chat === "object" ? (d.chat as Record<string, unknown>) : {}
    const name = field(chat, "name") || field(d, "chat")
    write(`${field(d, "id")}  ${name}  ${field(d, "state")}  rev${num(d.revision)}  ${field(d, "text")}`.trimEnd())
  }
}

/** The queued messages, one per line: id, chat, when, state, text. */
export function renderQueue(items: Record<string, unknown>[]): void {
  if (items.length === 0) {
    write("no queued messages")
    return
  }
  for (const item of items) {
    const chat = item.chat && typeof item.chat === "object" ? (item.chat as Record<string, unknown>) : {}
    const name = field(chat, "name") || field(item, "chat")
    const sendAfter = typeof item.sendAfter === "number" ? item.sendAfter : 0
    const when = sendAfter > 0 ? new Date(sendAfter * 1000).toISOString().replace("T", " ").slice(0, 16) : "asap"
    const state = field(item, "state")
    const label = field(item, "label")
    write(`${field(item, "id")}  ${name}  ${when}  ${state}  ${label}  ${field(item, "text")}`.trimEnd())
  }
}

/** The `{state, ...}` answer of refresh and backfill in human form. */
export function renderHistoryResult(result: Record<string, unknown>): void {
  const state = field(result, "state") || "unknown"
  const parts = [`${state}`]
  if (result.conversations !== undefined) parts.push(`${num(result.conversations)} chats`)
  if (result.messages !== undefined) parts.push(`${num(result.messages)} messages`)
  if (result.has_more === true) parts.push("more available")
  if (result.retry_at !== undefined) parts.push(`retry at ${new Date(Number(result.retry_at) * 1000).toISOString()}`)
  write(parts.join("  "))
  const hint = field(result, "hint")
  if (hint) write(hint)
}

export function renderToken(result: Record<string, unknown>): void {
  write(`token: ${text(result.token)}`)
  write(`profile: ${text(result.profile)}`)
  if (result.id !== undefined) write(`id: ${text(result.id)}`)
}

export function renderGroups(groups: Record<string, unknown>[]): void {
  if (groups.length === 0) {
    write("no groups")
    return
  }
  for (const g of groups) {
    const name = field(g, "name") || field(g, "jid")
    const topic = field(g, "topic")
    const participants = num(g.participant_count)
    write(`${name}  ${topic !== "" ? `(${topic})` : ""}  ${participants} participants`.trimEnd())
  }
}

export function renderGroupInfo(info: Record<string, unknown>): void {
  const g = (info.group ?? {}) as Record<string, unknown>
  const name = field(g, "name") || field(g, "jid")
  const topic = field(g, "topic")
  const owner = field(g, "owner")
  const created = typeof g.created_at === "number" ? new Date(g.created_at * 1000).toISOString().slice(0, 16) : ""
  const updated = typeof g.updated_at === "number" ? new Date(g.updated_at * 1000).toISOString().slice(0, 16) : ""
  write(`Group: ${name}`)
  if (topic !== "") write(`Topic: ${topic}`)
  if (owner !== "") write(`Owner: ${owner}`)
  write(`Created: ${created}`)
  write(`Updated: ${updated}`)
  write(`Participants: ${field(info, "participants")?.length ?? 0}`)
}

export function renderParticipants(participants: Record<string, unknown>[]): void {
  if (participants.length === 0) {
    write("no participants")
    return
  }
  for (const p of participants) {
    const name = field(p, "name") || field(p, "contact")
    const role = field(p, "role")
    const added = typeof p.added_at === "number" ? new Date(p.added_at * 1000).toISOString().slice(0, 16) : ""
    write(`${name}  ${role !== "" ? `(${role})` : ""}  ${added}`.trimEnd())
  }
}

export function renderSnapshot(result: Record<string, unknown>): void {
  if (result.out !== undefined) {
    write(`exported to: ${result.out}`)
    write(`conversations: ${result.conversations ?? 0}`)
    write(`messages: ${result.messages ?? 0}`)
  } else if (result.dir !== undefined) {
    write(`imported from: ${result.dir}`)
    write(`conversations imported: ${result.conversations ?? 0}`)
    write(`messages imported: ${result.messages ?? 0}`)
    write(`contacts imported: ${result.contacts ?? 0}`)
    write(`groups imported: ${result.groups ?? 0}`)
  } else {
    write("snapshot result")
    for (const key of Object.keys(result).sort()) {
      write(`  ${key}: ${text(result[key])}`)
    }
  }
}

/** The accounts, one per line: who it is, what it may do, whether it has a token. */
export function renderAccounts(accounts: AccountRow[]): void {
  if (accounts.length === 0) {
    write("no accounts")
    return
  }
  for (const a of accounts) {
    const marker = a.current ? "*" : " "
    const role = a.role === "human" ? "human (may send)" : "agent (read and draft)"
    const token = a.hasToken ? "token" : "no token"
    const caps = capabilityText(a)
    write(`${marker} ${a.name}  ${role}  ${token}  ${caps}`.trimEnd())
  }
}

/** The state of the accounts: the device state and the health next to it. */
export function renderAccountStatus(accounts: AccountRow[]): void {
  if (accounts.length === 0) {
    write("no accounts")
    return
  }
  for (const a of accounts) {
    const marker = a.current ? "*" : " "
    write(`${marker} ${a.name}  ${a.role}  ${a.state}  health: ${a.health}  ${a.hasToken ? "token" : "no token"}`.trimEnd())
  }
}

/** The tokens the daemon keeps, without their secrets. */
export function renderTokens(tokens: AgentTokenRow[]): void {
  if (tokens.length === 0) {
    write("no tokens")
    return
  }
  for (const t of tokens) {
    const state = t.active ? "active" : `revoked ${t.revokedAt ?? "?"}`
    write(`${t.id}  ${t.profile}  ${state}  created ${t.createdAt}`)
  }
}

function capabilityText(a: AccountRow): string {
  const bits: string[] = []
  if (a.readChats.length > 0) bits.push(`reads ${a.readChats.join(", ")}`)
  if (a.readWindowDays !== null) bits.push(`window ${a.readWindowDays}d`)
  if (a.readFields.length > 0) bits.push(`fields ${a.readFields.join(", ")}`)
  if (a.draftChats.length > 0) bits.push(`drafts ${a.draftChats.join(", ")}`)
  return bits.length > 0 ? bits.join("; ") : "no capabilities"
}

export function renderDoctor(info: Record<string, unknown>): void {
  for (const key of Object.keys(info).sort()) {
    write(`${key}: ${text(info[key])}`)
  }
}
