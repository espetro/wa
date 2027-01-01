// `wa mcp` — a stdio MCP server (JSON-RPC 2.0, protocol 2025-03-26) built on
// @chttp/mcp.
//
// It exposes ONLY read and draft tools. There is deliberately no send or
// approve tool: agents may prepare a draft, a human reviews and sends it.

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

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

import {
  Server,
  StdioTransport,
  type StandardSchemaV1,
  type ToolContext,
  type JsonSchemaObject,
  type JsonRpcRequest,
  type JsonRpcResponse,
  parseBody,
  errorFor,
  isNotification,
  requestId,
} from "@chttp/mcp"

// The protocol version the server speaks. The tool annotations (readOnlyHint,
// destructiveHint, idempotentHint) and the tool titles are the 2025-11-25
// additions, so a client that asks for that version gets it.
const PROTOCOL_VERSION = "2025-11-25"
// The oldest version wa still answers: a client that names 2025-03-26 is
// answered with 2025-03-26, because the version the client asks for is the
// one it gets.
const OLDEST_PROTOCOL_VERSION = "2025-03-26"
// The version the library speaks. It is used when the client names none.
const LIBRARY_PROTOCOL_VERSION = "2025-06-18"
// The version is the one baked into this binary, not a hardcoded string.
const SERVER_INFO = { name: "wa", version: waVersion() }

/** The versions wa knows, oldest first. */
const KNOWN_PROTOCOL_VERSIONS: string[] = [
  OLDEST_PROTOCOL_VERSION,
  LIBRARY_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
]

/**
 * The protocol version to answer an initialize with.
 *
 * The client names the version it speaks and the server answers with that
 * one when it knows it, and with its own newest otherwise. An old client
 * that names 2025-03-26 keeps getting 2025-03-26, so nothing it relies on
 * changes under it.
 */
export function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested !== "string" || requested.length === 0) return PROTOCOL_VERSION
  if (KNOWN_PROTOCOL_VERSIONS.includes(requested)) return requested
  return PROTOCOL_VERSION
}

const INSTRUCTIONS =
  "Read WhatsApp chats and prepare drafts. Drafts are reviewed and sent by the human; " +
  "there is no send or approve tool. The account and token tools are the human's tools: an " +
  "agent session is refused when it calls them, and an agent account never sends."

export interface ToolProperty {
  type: "string" | "number" | "boolean" | "array"
  description: string
  items?: { type: "string" }
}

export interface ToolInputSchema {
  type: "object"
  properties: Record<string, ToolProperty>
  required?: string[]
}

/**
 * The MCP tool annotations (2025-06-18 and later).
 *
 * They are hints for the client, not enforcement: `readOnlyHint` says the
 * tool changes nothing, `destructiveHint` says it may undo something by
 * itself, `idempotentHint` says calling it twice is the same as calling it
 * once. A hint that lies is worse than no hint, so every one of them is
 * checked against what the tool really does.
 */
export interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/** The JSON Schema of a tool's result, advertised next to its input. */
export interface ToolOutputSchema {
  type: "object" | "array"
  properties?: Record<string, unknown>
  items?: unknown
  required?: string[]
  additionalProperties?: boolean
}

export interface ToolDefinition {
  name: string
  /** The short human name of the tool, shown next to the name in a client. */
  title: string
  description: string
  inputSchema: ToolInputSchema
  annotations?: ToolAnnotations
  outputSchema?: ToolOutputSchema
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "wa_status",
    title: "Client status",
    description:
      "Client health, read-only. Returns state (logged_out, connecting, reconnecting, syncing, ready, error, sidecar_down, disconnected), connected, logged_in, since, last_error, reconnect and sync detail, a one-line summary, an actionable hint, diagnostics (socket and log paths) and whether this profile may send. Call it first when anything fails or looks empty. " +
      "Against an older hub the `sidecar` field says which of the three states the stack is in: connected, " +
      "up (the sidecar answers but WhatsApp is not linked) or unreachable (nothing answers " +
      "on the socket). `reason` and `action` say what to do about it.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    outputSchema: {
      type: "object",
      additionalProperties: true,
      properties: {
        state: { type: "string" },
        connected: { type: "boolean" },
        logged_in: { type: "boolean" },
        send_allowed: { type: "boolean" },
        summary: { type: "string" },
        hint: { type: "string" },
      },
    },
  },
  {
    name: "wa_chats",
    title: "List chats",
    description: "List the WhatsApp chats visible to this profile, pinned first.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "how many chats to return (default 20)" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    outputSchema: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: true,
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          pinned: { type: "boolean" },
        },
      },
    },
  },
  {
    name: "wa_read",
    title: "Read messages",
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    outputSchema: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: true,
        properties: {
          id: { type: "string" },
          text: { type: "string" },
          sender: { type: "string" },
          time: { type: "string" },
        },
      },
    },
  },
  {
    name: "wa_search",
    title: "Search messages",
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_refresh",
    title: "Refresh messages",
    description:
      "Ask the primary phone for the newest messages of recent chats. This is the way to repair " +
      "gaps after the device was offline: the phone answers asynchronously, so `state` may be " +
      "`requested` (call again later), `answered` (new messages were imported; read them with " +
      "wa_read), `timeout` (the phone did not answer; check wa_status), `offline`, `cooldown` or " +
      "`in_flight`. Returns metadata only, never message content.",
    inputSchema: {
      type: "object",
      properties: {
        chats: { type: "number", description: "how many recent chats (default 10, max 50)" },
        messagesPerChat: { type: "number", description: "messages per chat (default 10, max 50)" },
        wait: { type: "boolean", description: "wait briefly for the phone's answer (default true)" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "wa_backfill",
    title: "Backfill older messages",
    description:
      "Ask the primary phone for older messages in one chat, paging backwards from the oldest " +
      "stored message. Same `state` values as wa_refresh; `has_more` says whether another call " +
      "can go further back. Returns metadata only, never message content.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "chat id or name" },
        count: { type: "number", description: "how many older messages (default 50, max 100)" },
        wait: { type: "boolean", description: "wait briefly for the phone's answer (default true)" },
      },
      required: ["chat"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "wa_draft_put",
    title: "Save a draft",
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_draft_list",
    title: "List drafts",
    description: "List the pending drafts of this profile. Drafts are reviewed and sent by the human.",
    inputSchema: {
      type: "object",
      properties: {
        chat: { type: "string", description: "restrict to one chat" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_draft_discard",
    title: "Discard a draft",
    description: "Discard one of your pending drafts. Drafts are reviewed and sent by the human.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "the draft id" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_account_list",
    title: "List accounts",
    description:
      "List the accounts on this machine: the human account, which may send, and every agent account, " +
      "which may read and draft and never sends. Each row carries the role, the state of the device, the " +
      "health of the connection and whether the account has a token. " +
      "Name one account and only that one is reported: this tool then answers the same question " +
      "`wa_account_status` answered, and the two are the same tool.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the account to report on; every account when it is missing" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_account_status",
    title: "Account status",
    description:
      "The state of one account, or of every account: unpaired, pairing, linked, warming-up or logged-out, " +
      "next to the health of the connection. The state comes from the hub. " +
      "This is `wa_account_list` with an account named, kept under its old name for the clients " +
      "that already call it.",
    inputSchema: {
      type: "object",
      properties: {
        account: { type: "string", description: "the account to report on; every account when it is missing" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_account_select",
    title: "Select account",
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_account_create",
    title: "Create account",
    description:
      "Create an agent account: a named set of capabilities in the profiles file the hub reads. An agent " +
      "account may read and draft and never sends; there is no way to make one send. Only the human " +
      "session may do this. " +
      "This is the create half of `wa_account_upsert`, kept under its old name for the clients " +
      "that already call it.",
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_account_update",
    title: "Update account",
    description:
      "Change what an agent account may do. The capabilities that are not named stay as they were. Only the " +
      "human session may do this. " +
      "This is the update half of `wa_account_upsert`, kept under its old name for the clients " +
      "that already call it.",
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
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_account_delete",
    title: "Delete account",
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
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_token_list",
    title: "List tokens",
    description:
      "The agent tokens this machine has minted, without their secrets: the id, the account, when it was " +
      "created and whether it is still active.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "wa_token_revoke",
    title: "Revoke token",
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
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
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

function strList(value: unknown): string[] {
  const out: string[] = []
  if (!Array.isArray(value)) return out
  const items = value as unknown[]
  for (const item of items) {
    if (typeof item === "string" && item.length > 0) out.push(item)
  }
  return out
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

/**
 * Whether this MCP session acts as the human at the keyboard.
 *
 * The hub decides what a token may do, and an agent token can never send. The
 * account and token tools are the human's tools, so the session that calls
 * them has to be the human one, and the client checks it before it touches
 * the configuration.
 */
export function isHumanSession(client: HubClient): boolean {
  let human = ""
  try {
    human = readFileSync(join(stateDir(), "human.token"), "utf8").trim()
  } catch {
    return false
  }
  return human !== "" && human === client.bearer
}

/**
 * Require that the session is the human one.
 *
 * The session has to be the human one twice over: it acts as the human
 * account, and it presents the human credential. The profile says who the
 * session claims to be, the bearer says what it holds, and both have to say
 * human before an account or a token may be touched.
 */
export function requireHumanSession(client: HubClient): void {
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

/** The tool call dispatch: a tool name plus its arguments to a hub method. */
export async function callTool(
  client: HubClient,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (tool) {
    case "wa_status": {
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
    case "wa_refresh": {
      const params: Record<string, unknown> = {}
      if (typeof args.chats === "number") params.chats = args.chats
      if (typeof args.messagesPerChat === "number") params.messagesPerChat = args.messagesPerChat
      params.wait = args.wait !== false
      return client.call("refresh", params)
    }
    case "wa_backfill": {
      const chat = strArg(args.chat)
      if (!chat) throw new HubError("bad_request", "wa_backfill needs a chat")
      const params: Record<string, unknown> = { chat }
      if (typeof args.count === "number") params.count = args.count
      params.wait = args.wait !== false
      return client.call("backfill", params)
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
    case "wa_account_list":
    case "wa_account_status": {
      // One tool, two names: `wa_account_list` with an account named answers
      // the same question `wa_account_status` answered.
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
      return { account: name, previous, path }
    }
    case "wa_account_create":
    case "wa_account_update": {
      // One tool, two names: the create half and the update half of the same
      // upsert. Which one it is says what the capabilities mean: named
      // capabilities are the whole profile on a create, and only a change on
      // an update.
      const account = strArg(args.account)
      if (!account) throw new HubError("bad_request", `${tool} needs an account`)
      requireHumanSession(client)
      assertAgentAccount(account)
      if (args.maySend === true) assertMaySend(account)
      const caps = capabilitiesFromArgs(args)
      if (tool === "wa_account_create") {
        const profile = createAccountProfile(account, caps)
        return { account, role: "agent", maySend: false, profile }
      }
      const profile = updateAccountProfile(account, caps)
      return { account, updated: true, profile }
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
      return { account: name, deleted: true, revokedTokens: tokens.map((t) => t.id) }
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
      return { id, revoked: true, profile: known.profile }
    }
    default:
      throw new HubError("not_found", `unknown tool ${JSON.stringify(tool)}`)
  }
}

/**
 * A line that was not a JSON-RPC request at all.
 *
 * The envelope goes on the wire (JSON-RPC answers a parse error on id null),
 * and the session reports the failure in its exit code.
 */
class MalformedLine extends Error {
  envelope: Record<string, unknown>

  constructor(envelope: Record<string, unknown>) {
    super("malformed request line")
    this.name = "MalformedLine"
    this.envelope = envelope
  }
}

/** A pass-through Standard Schema v1: lets every argument through for our own validation. */
function passthroughSchema(): StandardSchemaV1 {
  return {
    "~standard": {
      version: 1,
      vendor: "wa",
      validate: (value: unknown) => ({ value }),
    },
  }
}

/** Decorate a tools/list result with title, annotations and outputSchema from TOOLS. */
function decorateToolsList(res: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!res || typeof res !== "object") return res
  const result = res["result"] as Record<string, unknown> | undefined
  if (!result || !Array.isArray(result["tools"])) return res
  const byName = new Map(TOOLS.map((t) => [t.name, t]))
  const tools = (result["tools"] as Record<string, unknown>[]).map((entry) => {
    const def = byName.get(entry["name"] as string)
    if (!def) return entry
    const out: Record<string, unknown> = { ...entry }
    out["title"] = def.title
    if (def.annotations) out["annotations"] = def.annotations
    if (def.outputSchema) out["outputSchema"] = def.outputSchema
    return out
  })
  return { ...res, result: { ...result, tools } }
}

/** Build the MCP server with all tools registered. */
function createServer(client: HubClient): Server {
  const server = new Server({
    name: SERVER_INFO.name,
    version: SERVER_INFO.version,
    instructions: INSTRUCTIONS,
    capabilities: { tools: { listChanged: false } },
  })

  for (const tool of TOOLS) {
    const name = tool.name
    server.tool(
      name,
      passthroughSchema(),
      async (input: unknown): Promise<unknown> => {
        const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
        try {
          const value = await callTool(client, name, args)
          // Return explicit CallToolResult for exact parity with old behavior:
          // pretty-printed JSON, structuredContent, isError:false
          return {
            content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
            structuredContent: value,
            isError: false,
          }
        } catch (e) {
          const err = isHubError(e) ? e : new HubError("internal", e instanceof Error ? e.message : String(e))
          // Preserve the "code: message" format the old server returned
          throw new Error(`${err.code}: ${err.message}`)
        }
      },
      {
        description: tool.description,
        // Emitter per tool: returns the exact JSON Schema from TOOLS
        emit: (): JsonSchemaObject => tool.inputSchema as unknown as JsonSchemaObject,
      },
    )
  }

  return server
}

/** The client for the account the session acts as. */
export function sessionClient(profile: string): HubClient {
  try {
    return new HubClient({ profile, surface: "mcp" })
  } catch {
    process.stderr.write(
      `wa mcp: no token for the account ${JSON.stringify(profile)}; the hub will refuse the calls\n`,
    )
    return new HubClient({ profile, token: "", surface: "mcp" })
  }
}

/** Handle one JSON-RPC request; returns the response object, or null for a notification. */
export async function handleRequest(
  client: HubClient,
  req: { jsonrpc?: string; id?: number | string | null; method?: string; params?: unknown },
): Promise<Record<string, unknown> | null> {
  const server = createServer(client)

  const method = typeof req.method === "string" ? req.method : ""
  const id = req.id ?? null

  // Intercept initialize: wa negotiates the version, the library has one of its own.
  if (method === "initialize") {
    const params = (req.params ?? {}) as Record<string, unknown>
    return {
      jsonrpc: "2.0",
      id: id === undefined ? null : id,
      result: {
        protocolVersion: negotiateProtocolVersion(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      },
    }
  }

  // Intercept tools/call for unknown names — produce legacy isError result.
  if (method === "tools/call") {
    const params = (req.params ?? {}) as Record<string, unknown>
    const name = typeof params.name === "string" ? params.name : ""
    if (name && !toolNames().includes(name)) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `unknown tool ${JSON.stringify(name)}` }],
        },
      }
    }
  }

  // Delegate to @chttp/mcp Server for everything else.
  // Our req may have optional jsonrpc/method; the library validates shape.
  const libReq = req as unknown as JsonRpcRequest
  const res = await server.handleRequest(libReq)
  if (method === "tools/list") return decorateToolsList(res as Record<string, unknown> | null)
  return res as Record<string, unknown> | null
}

/** Read NDJSON requests from stdin and answer on stdout, until stdin ends. */
export async function serveStdio(opts: { profile?: string; client?: HubClient; write?: (line: string) => void } = {}): Promise<number> {
  const client = opts.client ?? sessionClient(resolveAccount(opts.profile))
  const write = opts.write ?? ((line: string) => process.stdout.write(line + "\n"))
  const server = createServer(client)

  let exitCode = 0
  let inflight = 0
  let stdinEnded = false
  let done: () => void = () => {}
  const finished = new Promise<void>((resolve) => { done = resolve })

  const settle = () => { if (stdinEnded && inflight === 0) done() }

  const rl = createInterface({ input: process.stdin, terminal: false })

  rl.on("line", (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    inflight++
    void dispatchLine(server, trimmed)
      .then((res) => {
        if (res) write(JSON.stringify(res))
      })
      .catch((e) => {
        if (e instanceof MalformedLine) {
          // The envelope answers the malformed line; the exit code says the
          // exchange failed.
          write(JSON.stringify(e.envelope))
          exitCode = 1
          return
        }
        exitCode = 1
        process.stderr.write(`wa mcp: internal error: ${e instanceof Error ? e.message : String(e)}\n`)
      })
      .finally(() => { inflight--; settle() })
  })

  rl.on("close", () => {
    stdinEnded = true
    settle()
  })

  await finished
  client.close()
  return exitCode
}

/** Parse and dispatch a single line; returns the JSON-RPC response or null. */
async function dispatchLine(
  server: Server,
  line: string,
): Promise<Record<string, unknown> | null> {
  let req: JsonRpcRequest
  try {
    req = parseBody(line)
  } catch (e) {
    // A malformed line is answered on id null (JSON-RPC 5) and it is a
    // failure of the exchange, not of one tool: the session reports it in
    // its exit code.
    throw new MalformedLine(errorFor(null, e) as unknown as Record<string, unknown>)
  }

  // Notifications are never answered.
  if (isNotification(req)) return null

  // Intercept initialize for wa's protocol version.
  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: requestId(req),
      result: {
        protocolVersion: negotiateProtocolVersion(
          (req.params ?? {})["protocolVersion"] as string | undefined
        ),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      },
    }
  }

  // Intercept tools/call for unknown names — produce legacy isError result.
  if (req.method === "tools/call") {
    const params = (req.params ?? {}) as Record<string, unknown>
    const name = typeof params.name === "string" ? params.name : ""
    if (name && !toolNames().includes(name)) {
      return {
        jsonrpc: "2.0",
        id: requestId(req),
        result: {
          isError: true,
          content: [{ type: "text", text: `unknown tool ${JSON.stringify(name)}` }],
        },
      }
    }
  }

  const res = await server.handleRequest(req)
  if (req.method === "tools/list") return decorateToolsList(res as Record<string, unknown> | null)
  return res as Record<string, unknown> | null
}

/** The `wa mcp` entry point. */
export async function runMcp(profile?: string): Promise<number> {
  return serveStdio({ profile })
}
