// `wa account ...` and `wa token list|revoke`: the account commands.
//
// The commands edit the profiles file the hub reads, so what they write is
// what the hub enforces after the next start. Every write is atomic and
// validated first, and the file keeps the shape the hub has always read.
//
// The MCP server and the TUI use the same operations from hub/src/cli/account.ts,
// so there is one implementation of what an account is and one way to change it.

import { existsSync, rmSync } from "node:fs"

import {
  type AccountRow,
  type Capabilities,
  HUMAN_ACCOUNT,
  accountRole,
  assertAgentAccount,
  assertMayActAs,
  assertMaySend,
  collectAccounts,
  createAccountProfile,
  errorText,
  profilesPath,
  readAgentTokens,
  readProfiles,
  removeAccountProfile,
  resolveAccount,
  updateAccountProfile,
  validateAccountName,
  writeDefaultAccount,
} from "./account.ts"
import { ensureHub, probe, startDetached, stopOwnedDaemon } from "./daemon.ts"
import { HubClient, HubError } from "./hubclient.ts"
import { emitJson, jsonMode, renderAccounts, renderAccountStatus, renderTokens } from "./output.ts"
import { tokenPath } from "./paths.ts"

export interface AccountFlags {
  profile?: string
  json: boolean
  text: boolean
  /** Chats the account may read. */
  readChat?: string[]
  /** The window the account may read, like 30d. */
  readWindow?: string
  /** The fields the account may read. */
  readField?: string[]
  /** Chats the account may draft in. */
  draftChat?: string[]
  /** The user answered that the account may send. */
  maySend?: boolean
}

const USAGE = `usage: wa account create|list|select|update|delete|status [args]

  create <name> [--read-chat <glob>] [--read-window <30d>] [--read-field <field>]
                    [--draft-chat <glob>]
                      add an agent account: it may read and draft, never send
  list                              every account, its role, its state and its token
  select <name>                     the account clients act as by default
  update <name> [capability flags]  change what an account may do
  delete <name>                     remove an account and revoke its tokens
  status [name]                     the state of the accounts
`

/** The capabilities a command asked for. */
export function capabilitiesFrom(flags: AccountFlags): Capabilities {
  const caps: Capabilities = {}
  if (flags.readChat && flags.readChat.length > 0) caps.readChats = flags.readChat
  if (flags.readWindow !== undefined) caps.readWindow = flags.readWindow
  if (flags.readField && flags.readField.length > 0) caps.readFields = flags.readField
  if (flags.draftChat && flags.draftChat.length > 0) caps.draftChats = flags.draftChat
  return caps
}

function hasCapabilityFlags(flags: AccountFlags): boolean {
  return (
    (flags.readChat !== undefined && flags.readChat.length > 0) ||
    flags.readWindow !== undefined ||
    (flags.readField !== undefined && flags.readField.length > 0) ||
    (flags.draftChat !== undefined && flags.draftChat.length > 0)
  )
}

/** The account the command acts as. */
export function actingAccount(flags: AccountFlags): string {
  const name = resolveAccount(flags.profile)
  assertMayActAs(name)
  return name
}

/**
 * The account the account commands connect to the hub as.
 *
 * Managing the accounts is the person's own work, so the commands use the
 * human credential. The selected account says which account the clients act
 * as for the messages, not who the person at the keyboard is. A session that
 * names an account explicitly (--profile or WA_PROFILE) acts as that account
 * instead, and an agent account may not manage the accounts.
 */
export function hubProfile(flags: AccountFlags): string {
  const explicit = flags.profile ?? process.env.WA_PROFILE
  return explicit ?? HUMAN_ACCOUNT
}

/** Refuses an account command from a session that acts as an agent account. */
function assertHumanSession(flags: AccountFlags): void {
  const explicit = flags.profile ?? process.env.WA_PROFILE
  if (!explicit || accountRole(explicit) === "human") return
  throw new HubError(
    "denied",
    `the account ${JSON.stringify(explicit)} may not manage the accounts: an agent account reads and drafts, the human manages them`,
  )
}

/** A client for the account the command acts as, with the hub up when allowed. */
async function clientFor(flags: AccountFlags): Promise<HubClient> {
  const client = await optionalClient(flags)
  if (!client) {
    throw new HubError(
      "denied",
      `no token for the account ${JSON.stringify(hubProfile(flags))}: wa token create --profile <name> mints one`,
    )
  }
  return client
}

/**
 * A client when there is one: the account commands may run without a hub (the
 * profiles file is enough to show the accounts), so a missing token or an
 * unreachable hub is not an error here.
 */
async function optionalClient(flags: AccountFlags): Promise<HubClient | null> {
  if (process.env.WA_AUTOSTART !== "0") {
    try {
      await ensureHub()
    } catch {
      return null
    }
  }
  try {
    return new HubClient({ profile: hubProfile(flags) })
  } catch {
    return null
  }
}

/** Restarts the hub when one is running, so it picks the new profiles file up. */
async function restartHub(): Promise<boolean> {
  if (!(await probe())) return false
  const stopped = await stopOwnedDaemon()
  if (stopped.outcome === "refused" || stopped.outcome === "still-running") return false
  return await startDetached()
}

/** `wa account ...` */
export async function runAccountCommand(args: string[], flags: AccountFlags): Promise<number> {
  const sub = args[0]
  switch (sub) {
    case "create":
      return createAccount(args[1], flags)
    case "list":
      return listAccounts(flags, [])
    case "select":
      return selectAccount(args[1], flags)
    case "update":
      return updateAccount(args[1], flags)
    case "delete":
      return deleteAccount(args[1], flags)
    case "status":
      // The account name is optional: without one the status of every
      // account is reported.
      return listAccounts(flags, args.slice(1).filter((a): a is string => typeof a === "string" && a.length > 0), true)
    default:
      process.stderr.write(USAGE)
      return 2
  }
}

interface AccountDeleted {
  name: string
  deleted: boolean
  revokedTokens: string[]
}

interface TokenRevoked {
  id: string
  revoked: boolean
  profile: string
}

interface AccountUpdateResult {
  name: string
  updated: boolean
}

interface AccountSelection {
  account: string
  previous: string | null
  token: boolean
  path: string
}

function asJson(flags: AccountFlags): boolean {
  return jsonMode({ json: flags.json, tty: flags.text || Boolean(process.stdout.isTTY) })
}

async function listAccounts(flags: AccountFlags, only: string[], statusOnly = false): Promise<number> {
  let accounts: AccountRow[] = []
  let source: "hub" | "config" = "config"
  const client = await optionalClient(flags)
  try {
    const collected = await collectAccounts(client, { current: actingAccount(flags) })
    accounts = collected.accounts
    source = collected.source
  } finally {
    if (client) client.close()
  }
  if (only.length > 0) {
    const wanted = new Set(only)
    accounts = accounts.filter((a) => wanted.has(a.name))
    if (accounts.length === 0) {
      process.stderr.write(`error: no such account: ${only.join(", ")}\n`)
      return 1
    }
  }
  if (asJson(flags)) emitJson(accounts)
  else {
    if (statusOnly) renderAccountStatus(accounts)
    else renderAccounts(accounts)
    if (source === "config") {
      process.stdout.write(
        "the hub did not serve the profile list; this is what the configuration file holds\n",
      )
    }
  }
  return 0
}

async function createAccount(name: string | undefined, flags: AccountFlags): Promise<number> {
  if (!name) {
    process.stderr.write(USAGE)
    return 2
  }
  const caps = capabilitiesFrom(flags)
  try {
    assertHumanSession(flags)
    assertAgentAccount(name)
    if (flags.maySend) assertMaySend(name)
    createAccountProfile(name, caps)
  } catch (e) {
    process.stderr.write(`error: ${errorText(e)}\n`)
    return 2
  }
  const restarted = await restartHub()
  const row: AccountRow = {
    name,
    role: accountRole(name),
    maySend: false,
    state: "unknown",
    health: "unknown",
    hasToken: readAgentTokens().some((t) => t.profile === name && t.active),
    readChats: caps.readChats ?? [],
    readWindowDays: caps.readWindow ? Number(caps.readWindow.replace("d", "")) : null,
    readFields: caps.readFields ?? [],
    draftChats: caps.draftChats ?? [],
    current: resolveAccount(flags.profile) === name,
  }
  if (asJson(flags)) emitJson(row)
  else {
    process.stdout.write(`created the account ${name} (agent: may read and draft, may not send)\n`)
    process.stdout.write(`profiles file: ${profilesPath()}\n`)
    if (!hasCapabilityFlags(flags)) {
      process.stdout.write("the account may do nothing yet; give it capabilities with wa account update\n")
    }
    process.stdout.write(
      restarted
        ? "the hub was restarted and enforces the new account\n"
        : "the hub picks the account up at its next start\n",
    )
  }
  return 0
}

async function updateAccount(name: string | undefined, flags: AccountFlags): Promise<number> {
  if (!name) {
    process.stderr.write(USAGE)
    return 2
  }
  try {
    assertHumanSession(flags)
    assertAgentAccount(name)
    if (flags.maySend) assertMaySend(name)
    updateAccountProfile(name, capabilitiesFrom(flags))
  } catch (e) {
    process.stderr.write(`error: ${errorText(e)}\n`)
    return 2
  }
  const restarted = await restartHub()
  const updated: AccountUpdateResult = { name, updated: true }
  if (asJson(flags)) emitJson(updated)
  else {
    process.stdout.write(`updated the account ${name}\n`)
    process.stdout.write(
      restarted
        ? "the hub was restarted and enforces the new capabilities\n"
        : "the hub picks the change up at its next start\n",
    )
  }
  return 0
}

async function selectAccount(name: string | undefined, flags: AccountFlags): Promise<number> {
  if (!name) {
    process.stderr.write(USAGE)
    return 2
  }
  try {
    assertHumanSession(flags)
    validateAccountName(name)
    const profiles = readProfiles()
    if (name !== HUMAN_ACCOUNT && !profiles[name]) {
      throw new HubError("not_found", `no such account: ${JSON.stringify(name)}`)
    }
    assertMayActAs(name)
  } catch (e) {
    process.stderr.write(`error: ${errorText(e)}\n`)
    return 1
  }
  const previous = resolveAccount(undefined)
  const path = writeDefaultAccount(name)
  const hasToken = readAgentTokens().some((t) => t.profile === name && t.active)
  if (asJson(flags)) {
    const selected: AccountSelection = { account: name, previous, token: hasToken, path }
    emitJson(selected)
  } else {
    process.stdout.write(`the default account is now ${name}\n`)
    process.stdout.write("clients act as it until --profile or WA_PROFILE says otherwise\n")
    if (!hasToken) {
      process.stdout.write(`there is no token for ${name} yet: wa token create --profile ${name}\n`)
    }
  }
  return 0
}

async function deleteAccount(name: string | undefined, flags: AccountFlags): Promise<number> {
  if (!name) {
    process.stderr.write(USAGE)
    return 2
  }
  try {
    assertHumanSession(flags)
    assertAgentAccount(name)
  } catch (e) {
    process.stderr.write(`error: ${errorText(e)}\n`)
    return 2
  }
  const profiles = readProfiles()
  if (!profiles[name]) {
    process.stderr.write(`error: no such account: ${JSON.stringify(name)}\n`)
    return 1
  }
  // The account in use is the selected one: the account the clients act as by
  // default. The session that asks for the delete may be another one.
  const inUse = resolveAccount(undefined)
  if (inUse === name) {
    process.stderr.write(
      `error: the account ${JSON.stringify(name)} is in use; select another one with wa account select before deleting it\n`,
    )
    return 2
  }
  const tokens = readAgentTokens().filter((t) => t.profile === name && t.active)
  if (tokens.length > 0) {
    // The tokens go first: an account must never leave a token behind. If they
    // cannot be revoked the account stays, because a token without a profile
    // is a credential that outlives what it was minted for.
    let client: HubClient | null = null
    try {
      client = await clientFor(flags)
      for (const token of tokens) {
        await client.call("token.revoke", { id: token.id })
      }
    } catch (e) {
      process.stderr.write(
        `error: the tokens of ${JSON.stringify(name)} could not be revoked, so the account was not removed: ${errorText(e)}\n`,
      )
      return 2
    } finally {
      if (client) client.close()
    }
  }
  removeAccountProfile(name)
  removeTokenFile(name)
  const restarted = await restartHub()
  if (asJson(flags)) {
    const deleted: AccountDeleted = { name, deleted: true, revokedTokens: tokens.map((t) => t.id) }
    emitJson(deleted)
  } else {
    process.stdout.write(`deleted the account ${name}\n`)
    if (tokens.length > 0) process.stdout.write(`revoked ${tokens.length} token(s) of that account\n`)
    process.stdout.write(
      restarted
        ? "the hub was restarted and no longer knows the account\n"
        : "the hub drops the account at its next start\n",
    )
  }
  return 0
}

/** Removes the token file of an account, so a revoked token is not left on disk. */
function removeTokenFile(name: string): void {
  const path = tokenPath(name)
  try {
    if (existsSync(path)) rmSync(path, { force: true })
  } catch {
    // best effort: the token is revoked either way
  }
}

/** `wa token list|revoke` */
export async function runTokenCommand(args: string[], flags: AccountFlags): Promise<number> {
  const sub = args[0]
  if (sub === "list") return listTokens(flags)
  if (sub === "revoke") return revokeToken(args[1], flags)
  process.stderr.write("usage: wa token create|list|revoke [id]\n")
  return 2
}

async function listTokens(flags: AccountFlags): Promise<number> {
  const tokens = readAgentTokens()
  if (asJson(flags)) emitJson(tokens)
  else renderTokens(tokens)
  return 0
}

async function revokeToken(id: string | undefined, flags: AccountFlags): Promise<number> {
  if (!id) {
    process.stderr.write("usage: wa token revoke <id>\n")
    return 2
  }
  // The human token is not in the token list and cannot be revoked: it is the
  // credential of the person at the keyboard, and a mistyped id must not take
  // it away.
  if (id === HUMAN_ACCOUNT || id === "human.token") {
    process.stderr.write(
      `error: the ${HUMAN_ACCOUNT} token cannot be revoked; it is the credential of the person at the keyboard\n`,
    )
    return 2
  }
  const known = readAgentTokens().find((t) => t.id === id)
  if (!known) {
    process.stderr.write(`error: no such token: ${id}\n`)
    return 1
  }
  let client: HubClient | null = null
  try {
    assertHumanSession(flags)
    client = await clientFor(flags)
    await client.call("token.revoke", { id })
  } catch (e) {
    process.stderr.write(`error: ${errorText(e)}\n`)
    return 1
  } finally {
    if (client) client.close()
  }
  const revoked: TokenRevoked = { id, revoked: true, profile: known.profile }
  if (asJson(flags)) emitJson(revoked)
  else {
    process.stdout.write(`revoked the token ${id} of the account ${known.profile}\n`)
    process.stdout.write("a client presenting it is refused from now on\n")
  }
  return 0
}
