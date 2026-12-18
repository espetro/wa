// `wa account ...` and `wa token list|revoke`: the account commands.
//
// The commands edit the profiles file the hub reads, so what they write is
// what the hub enforces after the next start. Every write is atomic and
// validated first, and the file keeps the shape the hub has always read.

import { existsSync, rmSync } from "node:fs"

import {
  type AccountRow,
  type Capabilities,
  HUMAN_ACCOUNT,
  accountRole,
  applyCapabilities,
  assertMayActAs,
  buildProfile,
  collectAccounts,
  errorText,
  profilesPath,
  readAgentTokens,
  readProfiles,
  resolveAccount,
  validateAccountName,
  validateCapabilities,
  writeDefaultAccount,
  writeProfiles,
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
    (flags.readChat && flags.readChat.length > 0) ||
    flags.readWindow !== undefined ||
    (flags.readField && flags.readField.length > 0) ||
    (flags.draftChat && flags.draftChat.length > 0)
  )
}

/** The account the command acts as. */
export function actingAccount(flags: AccountFlags): string {
  const name = resolveAccount(flags.profile)
  assertMayActAs(name)
  return name
}

/** A client for the account the command acts as, with the hub up when allowed. */
async function clientFor(flags: AccountFlags): Promise<HubClient> {
  const client = await optionalClient(flags)
  if (!client) {
    throw new HubError(
      "denied",
      `no token for the account ${JSON.stringify(actingAccount(flags))}: wa token create --profile <name> mints one`,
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
    return new HubClient({ profile: actingAccount(flags) })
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
      return listAccounts(flags, args.slice(1), true)
    default:
      process.stderr.write(USAGE)
      return 2
  }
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
    client?.close()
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

/**
 * The may-send answer.
 *
 * The answer is always no: only the human account may send. A flag that says
 * yes is refused here, in the command, and not left to the hub to catch later.
 */
function refuseMaySend(name: string): void {
  throw new HubError(
    "denied",
    `the account ${JSON.stringify(name)} may not send: only the ${HUMAN_ACCOUNT} account sends, an agent account reads and drafts`,
  )
}

async function createAccount(name: string | undefined, flags: AccountFlags): Promise<number> {
  if (!name) {
    process.stderr.write(USAGE)
    return 2
  }
  validateAccountName(name)
  if (name === HUMAN_ACCOUNT) {
    process.stderr.write(`error: the ${HUMAN_ACCOUNT} account is built into the hub and always exists\n`)
    return 2
  }
  if (flags.maySend) {
    try {
      refuseMaySend(name)
    } catch (e) {
      process.stderr.write(`error: ${errorText(e)}\n`)
      return 2
    }
  }
  const profiles = readProfiles()
  if (profiles[name]) {
    process.stderr.write(`error: the account ${JSON.stringify(name)} already exists; use wa account update\n`)
    return 2
  }
  const caps = capabilitiesFrom(flags)
  validateCapabilities(caps)
  profiles[name] = buildProfile(caps)
  writeProfiles(profiles)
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
  validateAccountName(name)
  if (name === HUMAN_ACCOUNT) {
    process.stderr.write(`error: the ${HUMAN_ACCOUNT} account is built into the hub and cannot be edited\n`)
    return 2
  }
  if (flags.maySend) {
    try {
      refuseMaySend(name)
    } catch (e) {
      process.stderr.write(`error: ${errorText(e)}\n`)
      return 2
    }
  }
  const profiles = readProfiles()
  if (!profiles[name]) {
    process.stderr.write(`error: no such account: ${JSON.stringify(name)}\n`)
    return 1
  }
  const caps = capabilitiesFrom(flags)
  validateCapabilities(caps)
  profiles[name] = applyCapabilities(profiles[name], caps)
  writeProfiles(profiles)
  const restarted = await restartHub()
  if (asJson(flags)) emitJson({ name, updated: true, profile: profiles[name] })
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
  validateAccountName(name)
  const profiles = readProfiles()
  if (name !== HUMAN_ACCOUNT && !profiles[name]) {
    process.stderr.write(`error: no such account: ${JSON.stringify(name)}\n`)
    return 1
  }
  assertMayActAs(name)
  const previous = resolveAccount(undefined)
  const path = writeDefaultAccount(name)
  const tokens = readAgentTokens()
  const hasToken = tokens.some((t) => t.profile === name && t.active)
  if (asJson(flags)) {
    emitJson({ account: name, previous, token: hasToken, path })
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
  validateAccountName(name)
  if (name === HUMAN_ACCOUNT) {
    process.stderr.write(`error: the ${HUMAN_ACCOUNT} account is built into the hub and cannot be deleted\n`)
    return 2
  }
  const profiles = readProfiles()
  if (!profiles[name]) {
    process.stderr.write(`error: no such account: ${JSON.stringify(name)}\n`)
    return 1
  }
  const inUse = resolveAccount(flags.profile)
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
      client?.close()
    }
  }
  delete profiles[name]
  writeProfiles(profiles)
  removeTokenFile(name)
  const restarted = await restartHub()
  if (asJson(flags)) {
    emitJson({ name, deleted: true, revokedTokens: tokens.map((t) => t.id) })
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
    process.stderr.write(`error: the ${HUMAN_ACCOUNT} token cannot be revoked; it is the credential of the person at the keyboard\n`)
    return 2
  }
  const known = readAgentTokens().find((t) => t.id === id)
  if (!known) {
    process.stderr.write(`error: no such token: ${id}\n`)
    return 1
  }
  let client: HubClient | null = null
  try {
    client = await clientFor(flags)
    await client.call("token.revoke", { id })
  } catch (e) {
    process.stderr.write(`error: ${errorText(e)}\n`)
    return 1
  } finally {
    client?.close()
  }
  if (asJson(flags)) emitJson({ id, revoked: true, profile: known.profile })
  else {
    process.stdout.write(`revoked the token ${id} of the account ${known.profile}\n`)
    process.stdout.write("a client presenting it is refused from now on\n")
  }
  return 0
}
