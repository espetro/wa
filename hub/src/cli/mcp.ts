// `wa mcp` — a stdio MCP server (JSON-RPC 2.0, protocol 2025-03-26) written
// by hand, no dependencies.
//
// It exposes ONLY read and draft tools. There is deliberately no send or
// approve tool: agents may prepare a draft, a human reviews and sends it.

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { asHealth, fetchStatus } from "./status.ts"
import { HubClient, HubError, isHubError } from "./hubclient.ts"
import { stateDir } from "./paths.ts"
import { readRawStatus, shapeStatus } from "../status.ts"
import { waVersion } from "../version.ts"
import {
  type Capabilities,
  HUMAN_ACCOUNT,
  accountExists,
  assertAgentAccount,
  assertMayActAs,
  assertMaySend,
  collectAccounts,
  createAccountProfile,
  readAgentTokens,
  removeAccountProfile,
  resolveAccount,
  updateAccountProfile,
  validateAccountName,
  writeDefaultAccount,
} from "./account.ts"
import type { Field, RawProfile } from "../profile.ts"

const PROTOCOL_VERSION = "2025-03-26"
// The version is the one baked into this binary, not a hardcoded string.
const SERVER_INFO = { name: "wa", version: waVersion() }

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
}

/** One property of a tool input schema. */
export interface ToolProperty {
  type: "string" | "number" | "boolean" | "array"
  description: string
  items?: { type: "string" }
}

/** The input schema of a tool: an object with named properties. */
export interface ToolInputSchema {
  type: "object"
  properties: Record<string, ToolProperty>
  required?: string[]
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: ToolInputSchema
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "wa_status",
    description:
      "Client health, read-only. Returns state (logged_out, connecting, reconnecting, syncing, ready, error, sidecar_down, disconnected), connected, logged_in, since, last_error, reconnect and sync detail, a one-line summary, an actionable hint, diagnostics (socket and log paths) and whether this profile may send. Call it first when anything fails or looks empty. " +
      "Against an older hub the `sidecar` field says which of the three states the stack is in: connected, " +
      "up (the sidecar answers but WhatsApp is not linked) or unreachable (nothing answers " +
      "on the socket). `reason` and `action` say what to do about it.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "wa_chats",
    description: "List the WhatsApp chats visible to this profile, pinned first.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "how many chats to return (default 20)" },
      },
    },
  },
  {
    name: "wa_read",
    description: "Read the messages of one chat, oldest first. `before` pages older messages.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "chat id or name" },
        limit: { type: "number", description: "how many messages (default 30)" },
        before: { type: "string", description: "read messages older than this id" },
      },
      required: ["chat"],
    },
  },
  {
    name: "wa_search",
    description: "Full-text search across the messages visible to this profile.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "words to look for" },
        chat: { type: "string", description: "restrict the search to one chat" },
        limit: { type: "number", description: "how many matches (default 20)" },
      },
      required: ["query"],
    },
  },
  {
    name: "wa_draft_put",
    description:
      "Create or replace your pending draft in a chat. This NEVER sends anything: the draft is " +
      "reviewed and sent by the human, who may edit or discard it.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "chat id or name" },
        text: { type: "string", description: "the draft text" },
        replyTo: { type: "string", description: "message id this draft replies to" },
        note: { type: "string", description: "a note for the human reviewer" },
      },
      required: ["chat", "text"],
    },
  },
  {
    name: "wa_draft_list",
    description: "List the pending drafts of this profile. Drafts are reviewed and sent by the human.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "restrict to one chat" },
      },
    },
  },
  {
    name: "wa_draft_discard",
    description: "Discard one of your pending drafts. Drafts are reviewed and sent by the human.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "the draft id" },
      },
      required: ["id"],
    },
  },
  {
    name: "wa_account_list",
    description:
      "List the accounts on this machine: the human account, which may send, and every agent account, " +
      "which may read and draft and never sends. Each row carries the role, the state of the device, the " +
      "health of the connection and whether the account has a token.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "wa_account_status",
    description:
      "The state of one account, or of every account: unpaired, pairing, linked, warming-up or logged-out, " +
      "next to the health of the connection. The state comes from the hub.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the account to report on; every account when it is missing" },
      },
    },
  },
  {
    name: "wa_account_select",
    description:
      "Choose the account clients act as by default. The choice is the same one wa account select makes, " +
      "so the terminal and the agents act as the same account.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the account to act as" },
      },
      required: ["account"],
    },
  },
  {
    name: "wa_account_create",
    description:
      "Create an agent account: a named set of capabilities in the profiles file the hub reads. An agent " +
      "account may read and draft and never sends; there is no way to make one send. Only the human " +
      "session may do this.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the name of the account" },
        readChats: { type: "array", items: { type: "string" }, description: "chats it may read" },
        readWindow: { type: "string", description: "how far back it may read, like 30d" },
        readFields: { type: "array", items: { type: "string" }, description: "fields it may read" },
        draftChats: { type: "array", items: { type: "string" }, description: "chats it may draft in" },
      },
      required: ["account"],
    },
  },
  {
    name: "wa_account_update",
    description:
      "Change what an agent account may do. The capabilities that are not named stay as they were. Only the " +
      "human session may do this.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the name of the account" },
        readChats: { type: "array", items: { type: "string" }, description: "chats it may read" },
        readWindow: { type: "string", description: "how far back it may read, like 30d" },
        readFields: { type: "array", items: { type: "string" }, description: "fields it may read" },
        draftChats: { type: "array", items: { type: "string" }, description: "chats it may draft in" },
      },
      required: ["account"],
    },
  },
  {
    name: "wa_account_delete",
    description:
      "Remove an agent account and revoke the tokens that were minted for it, so no token outlives the " +
      "account it belongs to. The account in use cannot be removed. Only the human session may do this.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the name of the account" },
      },
      required: ["account"],
    },
  },
  {
    name: "wa_token_list",
    description:
      "The agent tokens this machine has minted, without their secrets: the id, the account, when it was " +
      "created and whether it is still active.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "wa_token_revoke",
    description:
      "Revoke an agent token. A client presenting it is refused from that moment on, even while it is in " +
      "use. The human token cannot be revoked. Only the human session may do this.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "the token id" },
      },
      required: ["id"],
    },
  },
]

function toolNames(): string[] {
  return TOOLS.map((t) => t.name)
}

function numArg(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.floor(value)
}

function strArg(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  return value.length > 0 ? value : undefined
}

export interface McpOptions {
  profile?: string
  client?: HubClient
  write?: (line: string) => void
}

interface McpAccountSelection {
  account: string
  previous: string | null
  path: string
}

interface McpAccountCreated {
  account: string
  role: string
  maySend: boolean
  profile: RawProfile
}

interface McpAccountUpdated {
  account: string
  updated: boolean
  profile: RawProfile
}

interface McpAccountDeleted {
  account: string
  deleted: boolean
  revokedTokens: string[]
}

interface McpTokenRevoked {
  id: string
  revoked: boolean
  profile: string
}

/** The tool call dispatch: a tool name plus its arguments to a hub method. */
export async function callTool(
  client: HubClient,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "wa_status": {
      // The hub's structured health when it has it. Against an older hub the
      // legacy status is shaped the way the CLI shapes it, so agents get the
      // device state and the action a logged-out device needs: wa never
      // re-pairs on its own.
      const raw = await fetchStatus(client)
      if (asHealth(raw)) return raw
      return shapeStatus(readRawStatus(raw))
    }
    case "wa_chats": {
      const limit = numArg(args.limit, 20)
      return client.call("chats", { limit })
    }
    case "wa_read": {
      const chat = strArg(args.chat)
      if (!chat) throw new HubError("bad_request", "wa_read needs a chat")
      const params: Record<string, unknown> = { chat, limit: numArg(args.limit, 30) }
      const before = strArg(args.before)
      if (before) params.before = before
      return client.call("read", params)
    }
    case "wa_search": {
      const query = strArg(args.query)
      if (!query) throw new HubError("bad_request", "wa_search needs a query")
      const params: Record<string, unknown> = { query, limit: numArg(args.limit, 20) }
      const chat = strArg(args.chat)
      if (chat) params.chat = chat
      return client.call("search", params)
    }
    case "wa_draft_put": {
      const chat = strArg(args.chat)
      const text = strArg(args.text)
      if (!chat) throw new HubError("bad_request", "wa_draft_put needs a chat")
      if (!text) throw new HubError("bad_request", "wa_draft_put needs a text")
      const params: Record<string, unknown> = { chat, text }
      const replyTo = strArg(args.replyTo)
      if (replyTo) params.replyTo = replyTo
      const note = strArg(args.note)
      if (note) params.note = note
      return client.call("draft.put", params)
    }
    case "wa_draft_list": {
      const params: Record<string, unknown> = {}
      const chat = strArg(args.chat)
      if (chat) params.chat = chat
      return client.call("draft.list", params)
    }
    case "wa_draft_discard": {
      const id = strArg(args.id)
      if (!id) throw new HubError("bad_request", "wa_draft_discard needs a draft id")
      return client.call("draft.discard", { id })
    }
    case "wa_account_list": {
      // The session's own account is the current one, not the selected one:
      // a session that acts as an account is not the selection.
      const collected = await collectAccounts(client, { current: client.profile })
      return collected.accounts
    }
    case "wa_account_status": {
      const collected = await collectAccounts(client, { current: client.profile })
      const only = strArg(args.account)
      if (!only) return collected.accounts
      const accounts = collected.accounts.filter((a) => a.name === only)
      if (accounts.length === 0) throw new HubError("not_found", `no such account: ${JSON.stringify(only)}`)
      return accounts
    }
    case "wa_account_select": {
      const name = strArg(args.account)
      if (!name) throw new HubError("bad_request", "wa_account_select needs an account")
      requireHumanSession(client)
      validateAccountName(name)
      if (!accountExists(name)) throw new HubError("not_found", `no such account: ${JSON.stringify(name)}`)
      assertMayActAs(name)
      const previous = resolveAccount(undefined)
      const path = writeDefaultAccount(name)
      const selected: McpAccountSelection = { account: name, previous, path }
      return selected
    }
    case "wa_account_create": {
      const name = strArg(args.account)
      if (!name) throw new HubError("bad_request", "wa_account_create needs an account")
      requireHumanSession(client)
      assertAgentAccount(name)
      if (args.maySend === true) assertMaySend(name)
      const profile = createAccountProfile(name, capabilitiesFromArgs(args))
      const created: McpAccountCreated = { account: name, role: "agent", maySend: false, profile }
      return created
    }
    case "wa_account_update": {
      const name = strArg(args.account)
      if (!name) throw new HubError("bad_request", "wa_account_update needs an account")
      requireHumanSession(client)
      assertAgentAccount(name)
      if (args.maySend === true) assertMaySend(name)
      const profile = updateAccountProfile(name, capabilitiesFromArgs(args))
      const updated: McpAccountUpdated = { account: name, updated: true, profile }
      return updated
    }
    case "wa_account_delete": {
      const name = strArg(args.account)
      if (!name) throw new HubError("bad_request", "wa_account_delete needs an account")
      requireHumanSession(client)
      assertAgentAccount(name)
      if (resolveAccount(undefined) === name) {
        throw new HubError("denied", `the account ${JSON.stringify(name)} is in use; select another one first`)
      }
      const tokens = readAgentTokens().filter((t) => t.profile === name && t.active)
      // The tokens go first: an account must never leave a token behind.
      for (const token of tokens) {
        await client.call("token.revoke", { id: token.id })
      }
      removeAccountProfile(name)
      const deleted: McpAccountDeleted = { account: name, deleted: true, revokedTokens: tokens.map((t) => t.id) }
      return deleted
    }
    case "wa_token_list": {
      return readAgentTokens()
    }
    case "wa_token_revoke": {
      const id = strArg(args.id)
      if (!id) throw new HubError("bad_request", "wa_token_revoke needs a token id")
      requireHumanSession(client)
      if (id === HUMAN_ACCOUNT) {
        throw new HubError("denied", "the human token cannot be revoked; it is the credential of the person at the keyboard")
      }
      const known = readAgentTokens().find((t) => t.id === id)
      if (!known) throw new HubError("not_found", `no such token: ${id}`)
      await client.call("token.revoke", { id })
      const revoked: McpTokenRevoked = { id, revoked: true, profile: known.profile }
      return revoked
    }
    default:
      throw new HubError("not_found", `unknown tool ${JSON.stringify(name)}`)
  }
}

/** The known field names, so an unknown one is not a capability. */
const FIELDS: string[] = ["text", "time", "sender", "media", "raw_ids"]

function toFields(values: string[]): Field[] {
  const out: Field[] = []
  for (const value of values) {
    if (FIELDS.includes(value)) out.push(value as Field)
  }
  return out
}

/** The capabilities a tool call asked for. */
function capabilitiesFromArgs(args: Record<string, unknown>): Capabilities {
  const caps: Capabilities = {}
  const readChats = strList(args.readChats)
  if (readChats.length > 0) caps.readChats = readChats
  const readFields = strList(args.readFields)
  if (readFields.length > 0) caps.readFields = toFields(readFields)
  const draftChats = strList(args.draftChats)
  if (draftChats.length > 0) caps.draftChats = draftChats
  const readWindow = strArg(args.readWindow)
  if (readWindow !== undefined) caps.readWindow = readWindow
  return caps
}

function strList(value: unknown): string[] {
  const out: string[] = []
  if (!Array.isArray(value)) return out
  const items = value as unknown[]
  for (const item of items) {
    if (typeof item === "string" && item.length > 0) out.push(item)
  }
  return out
}

/**
 * Whether this MCP session acts as the human at the keyboard.
 *
 * The hub decides what a token may do, and an agent token can never send. The
 * account and token tools are the human's tools, so the session that calls
 * them has to be the human one, and the client checks it before it touches
 * the configuration.
 */
function isHumanSession(client: HubClient): boolean {
  let human = ""
  try {
    human = readFileSync(join(stateDir(), "human.token"), "utf8").trim()
  } catch {
    return false
  }
  return human !== "" && human === client.bearer
}

function requireHumanSession(client: HubClient): void {
  // The session has to be the human one twice over: it acts as the human
  // account, and it presents the human credential. The profile says who the
  // session claims to be, the bearer says what it holds, and both have to say
  // human before an account or a token may be touched.
  if (client.profile !== HUMAN_ACCOUNT) {
    throw new HubError(
      "denied",
      `only the human session may manage accounts and tokens; this session acts as the account ${JSON.stringify(client.profile)}, and an agent account reads and drafts`,
    )
  }
  if (isHumanSession(client)) return
  throw new HubError(
    "denied",
    "only the human session may manage accounts and tokens; an agent reads and drafts",
  )
}

/** Handle one JSON-RPC request; returns the response object, or null for a notification. */
export async function handleRequest(
  client: HubClient,
  req: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  const id = req.id
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    if (id === undefined || id === null) return null
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request" } }
  }
  const method = req.method
  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            "Read WhatsApp chats and prepare drafts. Drafts are reviewed and sent by the human; " +
            "there is no send or approve tool. The account and token tools are the human's tools: an " +
            "agent session is refused when it calls them, and an agent account never sends.",
        },
      }
    }
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} }
    }
    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } }
    }
    if (method === "tools/call") {
      const params = (req.params ?? {}) as Record<string, unknown>
      const name = typeof params.name === "string" ? params.name : ""
      const args = (params.arguments ?? {}) as Record<string, unknown>
      if (!name) throw new HubError("bad_request", "tools/call needs a tool name")
      if (!toolNames().includes(name)) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `unknown tool ${JSON.stringify(name)}` }],
          },
        }
      }
      try {
        const value = await callTool(client, name, args)
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
            structuredContent: value,
            isError: false,
          },
        }
      } catch (e) {
        const err = isHubError(e) ? e : new HubError("internal", e instanceof Error ? e.message : String(e))
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `${err.code}: ${err.message}` }],
          },
        }
      }
    }
    if (id === undefined || id === null) return null
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${JSON.stringify(method)}` } }
  } catch (e) {
    const err = isHubError(e) ? e : new HubError("internal", e instanceof Error ? e.message : String(e))
    if (id === undefined || id === null) return null
    return { jsonrpc: "2.0", id, error: { code: -32603, message: err.message } }
  }
}

/**
 * The client for the account the session acts as.
 *
 * A session whose account has no credential yet still starts: the hub
 * refuses the calls and the account tools are refused by the profile anyway.
 * Failing to start would hide the reason behind a dead server.
 */
function sessionClient(profile: string): HubClient {
  try {
    return new HubClient({ profile, surface: "mcp" })
  } catch {
    process.stderr.write(
      `wa mcp: no token for the account ${JSON.stringify(profile)}; the hub will refuse the calls\n`,
    )
    return new HubClient({ profile, token: "", surface: "mcp" })
  }
}

/** Read NDJSON requests from stdin and answer on stdout, until stdin ends. */
export async function serveStdio(opts: McpOptions = {}): Promise<number> {
  // The session acts as the account every other path resolves: the flag, then
  // WA_PROFILE, then the selected account, then the human one. An agent
  // session therefore never gets the human's powers over the accounts.
  const client = opts.client ?? sessionClient(resolveAccount(opts.profile))
  const write = opts.write ?? ((line: string) => process.stdout.write(line + "\n"))
  let buffer = ""
  let exitCode = 0
  const decoder = new TextDecoder()
  let inflight = 0
  let stdinEnded = false
  let done: () => void = () => {}
  const finished = new Promise<void>((resolve) => {
    done = resolve
  })
  const checkDone = () => {
    if (stdinEnded && inflight === 0) done()
  }
  const respond = (res: Record<string, unknown> | null) => {
    if (res) write(JSON.stringify(res))
  }
  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }))
      return
    }
    if (!parsed || typeof parsed !== "object") return
    inflight++
    void handleRequest(client, parsed as JsonRpcRequest)
      .then(respond)
      .catch(() => {})
      .finally(() => {
        inflight--
        checkDone()
      })
  }
  process.stdin.on("data", (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true })
    let nl = buffer.indexOf("\n")
    while (nl >= 0) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      handleLine(line)
      nl = buffer.indexOf("\n")
    }
  })
  process.stdin.on("end", () => {
    if (buffer.trim()) handleLine(buffer)
    stdinEnded = true
    checkDone()
  })
  process.stdin.on("error", () => {
    stdinEnded = true
    checkDone()
  })
  await finished
  client.close()
  return exitCode
}

/** The `wa mcp` entry point. */
export async function runMcp(profile?: string): Promise<number> {
  return serveStdio({ profile })
}
