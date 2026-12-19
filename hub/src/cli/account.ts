// Accounts: the identities a wa client acts as.
//
// An account is a capability profile plus the token that carries it. The
// profiles live in `$XDG_CONFIG_HOME/wa/profiles.json`, the file the hub reads
// at start; these commands are the supported way to edit it, so a file written
// by hand and a file written by wa have the same shape and the same meaning.
//
// The human account is the one the hub builds in: it may send. Every other
// account is an agent account: it may read and draft, and it may never send.
// That boundary is enforced here and in the hub, not left to the file.
//
// The account a client acts as (the selected one) lives next to the profiles
// file, in `default-account`. There is one notion of it: the CLI, the MCP
// server and the TUI all read it, in the same order: the flag, then the
// environment, then that file, then the human account.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { warmupStatus } from "../onboard/warmup.ts"
import { type Field, type RawProfile, parseWindow, resolveProfile } from "../profile.ts"
import { HubError } from "./hubclient.ts"
import { DEFAULT_PROFILE, stateDir, tokenPath } from "./paths.ts"

/** The account the hub builds in. It is the only one that may send. */
export const HUMAN_ACCOUNT = DEFAULT_PROFILE

/** What an account is. */
export type AccountRole = "human" | "agent"

/**
 * The account states, the ones the flow model names: unpaired, pairing,
 * linked, warming-up and logged-out. `unknown` is what a client says when it
 * could not reach the hub and does not know.
 */
export type AccountState = "unpaired" | "pairing" | "linked" | "warming-up" | "logged-out" | "unknown"

/** The fields a profile may read. */
export const PROFILE_FIELDS: readonly Field[] = ["text", "time", "sender", "media", "raw_ids"]

/** The role of an account: the human one, or an agent one. */
export function accountRole(name: string): AccountRole {
  return name === HUMAN_ACCOUNT ? "human" : "agent"
}

/** Whether the account may send. Only the human account may. */
export function maySend(name: string): boolean {
  return accountRole(name) === "human"
}

/** `$XDG_CONFIG_HOME/wa`, else `~/.config/wa`. */
export function configDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "wa")
}

/** The profiles file: `$XDG_CONFIG_HOME/wa/profiles.json`. */
export function profilesPath(env: Record<string, string | undefined> = process.env): string {
  return join(configDir(env), "profiles.json")
}

/** Where the selected account is kept: `$XDG_CONFIG_HOME/wa/default-account`. */
export function defaultAccountPath(env: Record<string, string | undefined> = process.env): string {
  return join(configDir(env), "default-account")
}

/** The selected account, or null when the user never chose one. */
export function readDefaultAccount(env: Record<string, string | undefined> = process.env): string | null {
  try {
    const value = readFileSync(defaultAccountPath(env), "utf8").trim()
    return value === "" ? null : value
  } catch {
    return null
  }
}

/** Records the selected account. */
export function writeDefaultAccount(name: string, env: Record<string, string | undefined> = process.env): string {
  const path = defaultAccountPath(env)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, name + "\n", { mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // best effort
  }
  return path
}

/**
 * The account a client acts as: the flag, then the environment, then the
 * selected account, then the human one.
 */
export function resolveAccount(
  flag?: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  if (flag && flag !== "") return flag
  const fromEnv = env.WA_PROFILE
  if (fromEnv && fromEnv !== "") return fromEnv
  return readDefaultAccount(env) ?? HUMAN_ACCOUNT
}

/** Reads the profiles file. A file that is not there is an empty set of profiles. */
export function readProfiles(path: string = profilesPath()): Record<string, RawProfile> {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new HubError("bad_request", `the profiles file ${path} is not valid JSON: ${messageOf(e)}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HubError("bad_request", `the profiles file ${path} must hold an object of profiles`)
  }
  const out: Record<string, RawProfile> = {}
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new HubError("bad_request", `the profile ${JSON.stringify(name)} in ${path} is not an object`)
    }
    out[name] = value as RawProfile
  }
  return out
}

/**
 * Writes the profiles file atomically: a temporary file next to it, then a
 * rename, so a crash never leaves half a file behind. The shape is the one the
 * hub reads: `{ name: { extends?, read?, draft? } }`.
 */
export function writeProfiles(profiles: Record<string, RawProfile>, path: string = profilesPath()): void {
  validateProfiles(profiles)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(profiles, null, 2) + "\n", { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // best effort
  }
  renameSync(tmp, path)
}

/** Resolves every profile, so a broken one is caught before it is written. */
export function validateProfiles(profiles: Record<string, RawProfile>): void {
  for (const name of Object.keys(profiles)) {
    try {
      resolveProfile(profiles, name)
    } catch (e) {
      throw new HubError("bad_request", `the profile ${JSON.stringify(name)} is not valid: ${messageOf(e)}`)
    }
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Checks an account name and returns it. */
export function validateAccountName(name: string): string {
  if (!NAME_PATTERN.test(name)) {
    throw new HubError(
      "bad_request",
      `bad account name ${JSON.stringify(name)}: use letters, digits, dot, dash or underscore`,
    )
  }
  return name
}

/** The capabilities a command may set on a profile. */
export interface Capabilities {
  readChats?: string[]
  readWindow?: string
  readFields?: string[]
  draftChats?: string[]
}

/** Checks the capability flags before they are written. */
export function validateCapabilities(caps: Capabilities): void {
  if (caps.readWindow !== undefined) {
    try {
      parseWindow(caps.readWindow)
    } catch (e) {
      throw new HubError("bad_request", messageOf(e))
    }
  }
  for (const field of caps.readFields ?? []) {
    if (!PROFILE_FIELDS.includes(field as Field)) {
      throw new HubError(
        "bad_request",
        `bad field ${JSON.stringify(field)}: use ${PROFILE_FIELDS.join(", ")}`,
      )
    }
  }
}

/** The profile a new account starts with. */
export function buildProfile(caps: Capabilities): RawProfile {
  const profile: RawProfile = {}
  const read: NonNullable<RawProfile["read"]> = {}
  let hasRead = false
  if (caps.readChats) {
    read.chats = [...caps.readChats]
    hasRead = true
  }
  if (caps.readWindow !== undefined) {
    read.window = caps.readWindow
    hasRead = true
  }
  if (caps.readFields) {
    read.fields = [...caps.readFields] as Field[]
    hasRead = true
  }
  if (hasRead) profile.read = read
  if (caps.draftChats) profile.draft = { chats: [...caps.draftChats] }
  return profile
}

/** Applies the capabilities that were given, leaving the others alone. */
export function applyCapabilities(raw: RawProfile | undefined, caps: Capabilities): RawProfile {
  // The keys are written one by one, in the order the hub reads them, so the
  // native build and Node agree on the key order of the file. A spread here
  // would copy the keys in an order only Node knows.
  const base = raw ?? {}
  const next: RawProfile = {}
  if (base.extends !== undefined) next.extends = base.extends

  const read: NonNullable<RawProfile["read"]> = {}
  let hasRead = false
  if (base.read?.chats !== undefined) {
    read.chats = [...base.read.chats]
    hasRead = true
  }
  if (base.read?.window !== undefined) {
    read.window = base.read.window
    hasRead = true
  }
  if (base.read?.fields !== undefined) {
    read.fields = [...base.read.fields]
    hasRead = true
  }
  if (caps.readChats) {
    read.chats = [...caps.readChats]
    hasRead = true
  }
  if (caps.readWindow !== undefined) {
    read.window = caps.readWindow
    hasRead = true
  }
  if (caps.readFields) {
    read.fields = [...caps.readFields] as Field[]
    hasRead = true
  }

  const draft: NonNullable<RawProfile["draft"]> = {}
  let hasDraft = false
  if (base.draft?.chats !== undefined) {
    draft.chats = [...base.draft.chats]
    hasDraft = true
  }
  if (caps.draftChats) {
    draft.chats = [...caps.draftChats]
    hasDraft = true
  }

  if (hasRead) next.read = read
  if (hasDraft) next.draft = draft
  return next
}

/** The rules an agent account has to follow. Throws when the name breaks them. */
export function assertAgentAccount(name: string): void {
  validateAccountName(name)
  if (name === HUMAN_ACCOUNT) {
    throw new HubError(
      "denied",
      `the ${HUMAN_ACCOUNT} account is built into the hub and always exists`,
    )
  }
}

/**
 * The may-send answer.
 *
 * The answer is always no: only the human account may send. The rule is
 * enforced here and in the hub, not left to the file.
 */
export function assertMaySend(name: string): void {
  if (maySend(name)) return
  throw new HubError(
    "denied",
    `the account ${JSON.stringify(name)} may not send: only the ${HUMAN_ACCOUNT} account sends, an agent account reads and drafts`,
  )
}

/** Creates an agent account in the profiles file and returns what was written. */
export function createAccountProfile(name: string, caps: Capabilities): RawProfile {
  assertAgentAccount(name)
  validateCapabilities(caps)
  const profiles = readProfiles()
  if (profiles[name]) {
    throw new HubError(
      "bad_request",
      `the account ${JSON.stringify(name)} already exists; use wa account update`,
    )
  }
  const profile = buildProfile(caps)
  profiles[name] = profile
  writeProfiles(profiles)
  return profile
}

/** Changes what an account may do and returns the profile that was written. */
export function updateAccountProfile(name: string, caps: Capabilities): RawProfile {
  assertAgentAccount(name)
  validateCapabilities(caps)
  const profiles = readProfiles()
  if (!profiles[name]) {
    throw new HubError("not_found", `no such account: ${JSON.stringify(name)}`)
  }
  const next = applyCapabilities(profiles[name], caps)
  profiles[name] = next
  writeProfiles(profiles)
  return next
}

/** Removes an account from the profiles file. */
export function removeAccountProfile(name: string): void {
  assertAgentAccount(name)
  const profiles = readProfiles()
  if (!profiles[name]) {
    throw new HubError("not_found", `no such account: ${JSON.stringify(name)}`)
  }
  delete profiles[name]
  writeProfiles(profiles)
}

/** Whether an account exists: the human one, or a profile in the file. */
export function accountExists(name: string): boolean {
  if (name === HUMAN_ACCOUNT) return true
  return Object.keys(readProfiles()).includes(name)
}

/** A token the daemon keeps, without its secret. */
export interface AgentTokenRow {
  id: string
  profile: string
  createdAt: number
  revokedAt: number | null
  active: boolean
}

/** A row as the daemon writes it into tokens.json. */
interface AgentTokenFileRow {
  id?: string
  token?: string
  profile?: string
  createdAt?: number
  revokedAt?: number | null
}

/** The token file, as the daemon writes it. */
interface AgentTokenFile {
  tokens?: Record<string, AgentTokenFileRow>
}

/**
 * The agent tokens the daemon keeps, without their secrets. The daemon's
 * tokens.json is the only place the ids live, so reading it is how a client
 * learns which account a token belongs to.
 */
export function readAgentTokens(dir: string = stateDir()): AgentTokenRow[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"))
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== "object") return []
  // The token file is typed the way the daemon types it, so the two agree on
  // what a token row is.
  const file = parsed as AgentTokenFile
  const tokens = file.tokens
  if (!tokens || typeof tokens !== "object") return []
  const out: AgentTokenRow[] = []
  for (const row of Object.values(tokens)) {
    const id = typeof row.id === "string" ? row.id : ""
    if (id === "") continue
    const revokedAt = typeof row.revokedAt === "number" ? row.revokedAt : null
    out.push({
      id,
      profile: typeof row.profile === "string" ? row.profile : "",
      createdAt: typeof row.createdAt === "number" ? row.createdAt : 0,
      revokedAt,
      active: revokedAt === null,
    })
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return out
}

/** What the device the accounts share is doing. */
export interface DeviceFacts {
  connected: boolean
  loggedIn: boolean
  loggedOut: boolean
  /** The health state of the connection: ready, syncing, sidecar_down, ... */
  healthState: string
  /** Inside the read-only window that follows a new link. */
  warmup: boolean
}

/**
 * The account state, from the same states the flow model names: unpaired,
 * pairing, linked, warming-up and logged-out.
 */
export function accountState(facts: DeviceFacts): AccountState {
  if (facts.loggedOut) return "logged-out"
  if (facts.loggedIn && facts.connected) return facts.warmup ? "warming-up" : "linked"
  if (!facts.loggedIn && facts.healthState === "connecting") return "pairing"
  if (!facts.loggedIn) return "unpaired"
  return "unknown"
}

/** One account, as every surface shows it. */
export interface AccountRow {
  name: string
  role: AccountRole
  /** Whether the account may send. Only the human one may. */
  maySend: boolean
  state: AccountState
  /** The health state of the connection, next to the account state. */
  health: string
  /** Whether an active token exists for this account. */
  hasToken: boolean
  readChats: string[]
  readWindowDays: number | null
  readFields: string[]
  draftChats: string[]
  /** Whether this is the account the client acts as. */
  current: boolean
}

/** The hub calls an account surface needs. */
export interface AccountSource {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
}

interface ProfileFacts {
  name: string
  readChats: string[]
  readWindowDays: number | null
  readFields: string[]
  draftChats: string[]
}

function profileFactsFromRow(row: Partial<ProfileFacts>): ProfileFacts {
  return {
    name: typeof row.name === "string" ? row.name : "",
    readChats: [...(row.readChats ?? [])],
    readWindowDays: typeof row.readWindowDays === "number" ? row.readWindowDays : null,
    readFields: [...(row.readFields ?? [])],
    draftChats: [...(row.draftChats ?? [])],
  }
}

/** The profiles the hub enforces, read from the file when the hub will not say. */
export function profilesFromFile(path: string = profilesPath()): ProfileFacts[] {
  const raw = readProfiles(path)
  const out: ProfileFacts[] = []
  for (const name of Object.keys(raw)) {
    try {
      const p = resolveProfile(raw, name)
      out.push({
        name: p.name,
        readChats: [...p.readChats],
        readWindowDays: p.readWindowDays,
        readFields: [...p.readFields],
        draftChats: [...p.draftChats],
      })
    } catch {
      // A broken profile is left out of the list rather than breaking it.
    }
  }
  return out
}

/**
 * The accounts, with their state.
 *
 * The profiles come from the hub when it will tell them (a human client may
 * ask) and from the configuration file when it may not, so an agent still sees
 * the accounts without the hub handing it the whole list. The device state
 * always comes from the hub.
 */
export async function collectAccounts(
  source: AccountSource | null,
  opts: { env?: Record<string, string | undefined>; current?: string } = {},
): Promise<{ accounts: AccountRow[]; source: "hub" | "config" }> {
  const env = opts.env ?? process.env
  const current = opts.current ?? resolveAccount(undefined, env)

  let facts: ProfileFacts[] = []
  let origin: "hub" | "config" = "config"
  if (source) {
    try {
      const res = await source.call("profiles.list")
      const list = Array.isArray(res) ? res : []
      facts = list.map((row) => profileFactsFromRow(row as Parameters<typeof profileFactsFromRow>[0]))
      if (facts.length > 0) origin = "hub"
    } catch {
      facts = []
    }
  }
  if (facts.length === 0) facts = profilesFromFile(profilesPath(env))
  // The human account is built into the hub, so it exists even when the
  // profiles file does not mention it.
  if (!facts.some((f) => f.name === HUMAN_ACCOUNT)) {
    facts = [
      {
        name: HUMAN_ACCOUNT,
        readChats: ["*"],
        readWindowDays: null,
        readFields: [...PROFILE_FIELDS],
        draftChats: ["*"],
      },
      ...facts,
    ]
  }

  const device = await deviceFacts(source, env)
  const tokens = readAgentTokens(stateDir())
  const accounts: AccountRow[] = facts.map((fact) => {
    const role = accountRole(fact.name)
    return {
      name: fact.name,
      role,
      maySend: role === "human",
      state: accountState(device),
      health: device.healthState,
      hasToken: tokens.some((t) => t.profile === fact.name && t.active),
      readChats: fact.readChats,
      readWindowDays: fact.readWindowDays,
      readFields: fact.readFields,
      draftChats: fact.draftChats,
      current: fact.name === current,
    }
  })
  accounts.sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1))
  return { accounts, source: origin }
}

/** What the device is doing, from the hub. */
export async function deviceFacts(
  source: AccountSource | null,
  env: Record<string, string | undefined> = process.env,
): Promise<DeviceFacts> {
  const empty: DeviceFacts = {
    connected: false,
    loggedIn: false,
    loggedOut: false,
    healthState: "unknown",
    warmup: false,
  }
  if (!source) return empty
  let raw: {
    connected?: unknown
    logged_in?: unknown
    loggedIn?: unknown
    logged_out?: unknown
    loggedOut?: unknown
    link_state?: unknown
    state?: unknown
  } = {}
  try {
    const res = await source.call("health")
    if (res && typeof res === "object") raw = res as typeof raw
  } catch {
    try {
      const res = await source.call("status")
      if (res && typeof res === "object") raw = res as typeof raw
    } catch {
      return empty
    }
  }
  // The link state tells a device that was linked once and lost its link
  // apart from an install where no device was ever linked: only the first
  // one was logged out. Against a hub that sends no link state, the state
  // name says what it always said.
  const linkState = typeof raw.link_state === "string" ? raw.link_state : null
  const loggedOut =
    linkState === "was_linked" ||
    (linkState === null && (raw.logged_out === true || raw.loggedOut === true || raw.state === "logged_out"))
  const connected = raw.connected === true
  const loggedIn =
    raw.logged_in === true || raw.loggedIn === true || (linkState === null && raw.state === "logged_out")
  const healthState = typeof raw.state === "string" ? raw.state : connected ? "ready" : "disconnected"
  return { connected, loggedIn, loggedOut, healthState, warmup: insideWarmup(env) }
}

/** Whether the device is inside the read-only window that follows a new link. */
export function insideWarmup(env: Record<string, string | undefined> = process.env): boolean {
  try {
    void env
    return !warmupStatus(stateDir(), Date.now()).sendAllowed
  } catch {
    return false
  }
}

/**
 * The read-only boundary, enforced on the client side too: an agent account
 * may not act with the human token, because the hub trusts the token, not the
 * profile name, when it decides who may send.
 */
export function assertMayActAs(name: string): void {
  if (maySend(name)) return
  const human = readSecret(join(stateDir(), "human.token"))
  const own = readSecret(tokenPath(name))
  if (human !== "" && human === own) {
    throw new HubError(
      "denied",
      `the account ${JSON.stringify(name)} may not act with the human token: an agent account may read and draft, a human sends`,
    )
  }
}

function readSecret(path: string): string {
  try {
    return readFileSync(path, "utf8").trim()
  } catch {
    return ""
  }
}

/** The error text a command prints for a failure. */
export function errorText(e: unknown): string {
  if (e instanceof HubError) return `${e.code}: ${e.message}`
  return e instanceof Error ? e.message : String(e)
}
