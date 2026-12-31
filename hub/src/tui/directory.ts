// The shapes the TUI draws for the directory: contacts, groups and
// communities. Pure functions, like model.ts: no I/O, so they compile
// statically and are easy to test.

import { bool, num, rows, str } from "./model.ts"

/** A contact in the directory. */
export interface ContactView {
  id: string
  name: string
  status: string
  profile: string
  isContact: boolean
  isBlocked: boolean
}

/** A group in the directory. */
export interface GroupView {
  id: string
  name: string
  topic: string
  owner: string
  participantCount: number
  communityJid: string
  isCommunity: boolean
}

/** A participant of a group. */
export interface ParticipantView {
  id: string
  name: string
  role: string
}

/** A community in the directory. */
export interface CommunityView {
  id: string
  name: string
  groupCount: number
}

/** A group that belongs to a community. */
export interface CommunityGroupView {
  groupJid: string
  name: string
}

/** A contact row, or null when the payload is not one. */
export function normalizeContact(raw: unknown): ContactView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.id)
  if (!id) return null
  return {
    id,
    name: str(r.name) || id,
    status: str(r.status),
    profile: str(r.profile),
    isContact: bool(r.is_contact),
    isBlocked: bool(r.is_blocked),
  }
}

/** A group row, or null when the payload is not one. */
export function normalizeGroup(raw: unknown): GroupView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.jid) || str(r.id)
  if (!id) return null
  return {
    id,
    name: str(r.name) || id,
    topic: str(r.topic),
    owner: str(r.owner),
    participantCount: num(r.participantCount !== undefined ? r.participantCount : r.participant_count),
    communityJid: str(r.communityJid !== undefined ? r.communityJid : r.community_jid),
    isCommunity: bool(r.isCommunity !== undefined ? r.isCommunity : r.is_community),
  }
}

/** A participant row, or null when the payload is not one. */
export function normalizeParticipant(raw: unknown): ParticipantView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.contact) || str(r.id)
  if (!id) return null
  return {
    id,
    name: str(r.name) || id,
    role: str(r.role),
  }
}

/** A community row, or null when the payload is not one. */
export function normalizeCommunity(raw: unknown): CommunityView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const id = str(r.jid) || str(r.id)
  if (!id) return null
  return {
    id,
    name: str(r.name) || id,
    groupCount: num(r.groupCount !== undefined ? r.groupCount : r.group_count),
  }
}

/** A community member group, or null when the payload is not one. */
export function normalizeCommunityGroup(raw: unknown): CommunityGroupView | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  const groupJid = str(r.group) || str(r.group_jid) || str(r.groupJid)
  if (!groupJid) return null
  return { groupJid, name: str(r.name) || groupJid }
}

/** Every contact in a payload. */
export function normalizeContacts(payload: unknown): ContactView[] {
  const out: ContactView[] = []
  for (const raw of rows(payload)) {
    const contact = normalizeContact(raw)
    if (contact) out.push(contact)
  }
  return out
}

/** Every group in a payload. */
export function normalizeGroups(payload: unknown): GroupView[] {
  const out: GroupView[] = []
  for (const raw of rows(payload)) {
    const group = normalizeGroup(raw)
    if (group) out.push(group)
  }
  return out
}

/** Every participant in a payload. */
export function normalizeParticipants(payload: unknown): ParticipantView[] {
  const out: ParticipantView[] = []
  for (const raw of rows(payload)) {
    const participant = normalizeParticipant(raw)
    if (participant) out.push(participant)
  }
  return out
}

/** Every community in a payload. */
export function normalizeCommunities(payload: unknown): CommunityView[] {
  const out: CommunityView[] = []
  for (const raw of rows(payload)) {
    const community = normalizeCommunity(raw)
    if (community) out.push(community)
  }
  return out
}
