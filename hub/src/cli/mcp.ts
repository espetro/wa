// `wa mcp` — a stdio MCP server (JSON-RPC 2.0, protocol 2025-03-26) written
// by hand, no dependencies.
//
// It exposes ONLY read and draft tools. There is deliberately no send or
// approve tool: agents may prepare a draft, a human reviews and sends it.

import { asHealth, fetchStatus } from "./status.ts"
import { HubClient, HubError, isHubError } from "./hubclient.ts"
import { DEFAULT_PROFILE } from "./paths.ts"
import { readRawStatus, shapeStatus } from "../status.ts"
import { waVersion } from "../version.ts"

const PROTOCOL_VERSION = "2025-03-26"
// The version is the one baked into this binary, not a hardcoded string.
const SERVER_INFO = { name: "wa", version: waVersion() }

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: {
    type: "object"
    properties: Record<string, unknown>
    required?: string[]
  }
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
    default:
      throw new HubError("not_found", `unknown tool ${JSON.stringify(name)}`)
  }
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
            "there is no send or approve tool.",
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

/** Read NDJSON requests from stdin and answer on stdout, until stdin ends. */
export async function serveStdio(opts: McpOptions = {}): Promise<number> {
  const client = opts.client ?? new HubClient({ profile: opts.profile ?? DEFAULT_PROFILE })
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
