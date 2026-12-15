// `wa` entry point: every subcommand is a thin client of the hub daemon.

import { fetchStatus } from "./status.ts"
import { HubClient, HubError, isHubError } from "./hubclient.ts"
import { DEFAULT_PROFILE } from "./paths.ts"
import {
  emitJson,
  jsonMode,
  renderChats,
  renderDrafts,
  renderMessages,
  renderStatus,
  renderToken,
} from "./output.ts"

const HELP = `wa — WhatsApp hub client

Usage:
  wa [--profile <name>] [--json | --text] <command> [args]

Commands:
  status                        client health: logged in, connected, syncing, or what is wrong (--json for JSON)
  chats [--limit <n>]           list chats
  read <chat> [--limit <n>] [--before <id>]   read messages
  search <query> [--chat <chat>] [--limit <n>]  search messages
  watch [--events <a,b>]        stream NDJSON events to stdout
  draft put <chat> <text> [--reply-to <id>] [--note <text>]
  draft list [--chat <chat>]    list pending drafts
  draft discard <id>            discard a draft
  send <chat> <text> [--reply-to <id>]        human-only send
  token create [--profile <name>]             create an agent token
  pair [--code|--qr] [--phone +NN...] [--force]   pair this device (one-time wizard)
  doctor [--bundle <dir>]               PII-scrubbed diagnostics
  mcp                           MCP server over stdio
  daemon run|start|stop|status  manage the hub daemon
  sidecar status                what whatsapp-tui process and socket the hub would use (--json)
  sidecar restart [--binary <path>] [--dry-run] [--force] [--verify-timeout <s>] [--stop-timeout <s>]
                                  stop, (optionally upgrade), start and verify the sidecar; rolls back an upgrade that fails
  import nchat [--from dir] [--out path] [--dry-run] [--adopt-session]
                                  adopt nchat keys/theme/app config and sessions
  tui                           interactive terminal UI
`

interface Flags {
  profile?: string
  json: boolean
  text: boolean
  limit?: number
  before?: string
  chat?: string
  events?: string[]
  replyTo?: string
  note?: string
  code?: boolean
  qr?: boolean
  phone?: string
  force?: boolean
  bundle?: string
  from?: string
  out?: string
  dryRun: boolean
  binary?: string
  verifyTimeout?: number
  stopTimeout?: number
  adoptSession: boolean
  help: boolean
}

function parseFlags(args: string[]): { flags: Flags; pos: string[] } {
  const flags: Flags = { json: false, text: false, help: false, dryRun: false, adoptSession: false }
  const pos: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const next = () => {
      const v = args[++i]
      if (v === undefined) throw new HubError("bad_request", `missing value for ${a}`)
      return v
    }
    if (a === "--json") flags.json = true
    else if (a === "--text") flags.text = true
    else if (a === "--help" || a === "-h") flags.help = true
    else if (a === "--profile") flags.profile = next()
    else if (a === "--limit") {
      const n = Number(next())
      if (!Number.isInteger(n) || n <= 0) throw new HubError("bad_request", "--limit must be a positive integer")
      flags.limit = n
    } else if (a === "--before") flags.before = next()
    else if (a === "--chat") flags.chat = next()
    else if (a === "--events") flags.events = next().split(",").filter(Boolean)
    else if (a === "--reply-to") flags.replyTo = next()
    else if (a === "--note") flags.note = next()
    else if (a === "--code") flags.code = true
    else if (a === "--qr") flags.qr = true
    else if (a === "--phone") flags.phone = next()
    else if (a === "--force") flags.force = true
    else if (a === "--bundle") flags.bundle = next()
    else if (a === "--from") flags.from = next()
    else if (a === "--out") flags.out = next()
    else if (a === "--dry-run") flags.dryRun = true
    else if (a === "--binary") flags.binary = next()
    else if (a === "--verify-timeout" || a === "--stop-timeout") {
      const n = Number(next())
      if (!Number.isFinite(n) || n <= 0) throw new HubError("bad_request", `${a} must be a positive number of seconds`)
      if (a === "--verify-timeout") flags.verifyTimeout = n
      else flags.stopTimeout = n
    }
    else if (a === "--adopt-session") flags.adoptSession = true
    else if (a.startsWith("--")) throw new HubError("bad_request", `unknown flag ${a}`)
    else pos.push(a)
  }
  return { flags, pos }
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : []
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function clientFor(flags: Flags): HubClient {
  const profile = flags.profile ?? process.env.WA_PROFILE ?? DEFAULT_PROFILE
  return new HubClient({ profile })
}

async function runWatch(client: HubClient, flags: Flags): Promise<void> {
  await client.subscribe(flags.events, (ev) => {
    emitJson(ev)
  })
  await new Promise<void>((resolve, reject) => {
    client.onClose((err) => {
      if (process.exitCode === 0 || (err instanceof Error && err.message === "client closed")) resolve()
      else reject(err)
    })
    process.on("SIGINT", () => {
      client.close()
      resolve()
    })
    process.on("SIGTERM", () => {
      client.close()
      resolve()
    })
  })
}

export async function run(argv: string[]): Promise<number> {
  const { flags, pos } = parseFlags(argv)
  const cmd = pos[0]
  if (flags.help || !cmd) {
    process.stdout.write(HELP)
    return flags.help ? 0 : 1
  }
  if (cmd === "daemon") {
    const { runDaemon } = await import("./daemon.ts")
    return runDaemon(pos.slice(1))
  }
  if (cmd === "sidecar") {
    const sub = pos[1]
    if (sub !== "status" && sub !== "restart") {
      process.stderr.write("usage: wa sidecar status | wa sidecar restart [--binary <path>] [--dry-run] [--force]\n")
      return 2
    }
    const sc = await import("./sidecar.ts")
    const asJson = jsonMode({ json: flags.json, tty: flags.text || Boolean(process.stdout.isTTY) })
    if (sub === "status") {
      const st = await sc.sidecarStatus()
      if (asJson) emitJson(st)
      else process.stdout.write(sc.renderStatusText(st))
      return 0
    }
    const r = await sc.restartSidecar({
      binary: flags.binary,
      force: flags.force,
      dryRun: flags.dryRun,
      verifyTimeoutMs: flags.verifyTimeout !== undefined ? flags.verifyTimeout * 1000 : undefined,
      stopTimeoutMs: flags.stopTimeout !== undefined ? flags.stopTimeout * 1000 : undefined,
    })
    if (asJson) emitJson(r)
    else process.stdout.write(sc.renderRestart(r))
    return r.ok ? 0 : r.action === "refused" ? 2 : 1
  }
  if (cmd === "tui") {
    if (process.env.WA_AUTOSTART !== "0") {
      const { ensureHub } = await import("./daemon.ts")
      await ensureHub()
    }
    const { runTui } = await import("../tui/main.ts")
    return runTui({ profile: flags.profile })
  }
  if (cmd === "mcp") {
    const { runMcp } = await import("./mcp.ts")
    return runMcp(flags.profile)
  }
  if (cmd === "pair" || cmd === "doctor") {
    const { pairCommand, doctorCommand } = await import("../onboard/commands.ts")
    return cmd === "pair" ? pairCommand(flags) : doctorCommand(flags)
  }
  if (cmd === "import") {
    if (pos[1] !== "nchat") {
      process.stderr.write("usage: wa import nchat [--from dir] [--out path] [--dry-run] [--adopt-session]\n")
      return 1
    }
    const { importNchat, formatSummary } = await import("../importers/nchat.ts")
    try {
      const result = importNchat({
        from: flags.from,
        out: flags.out,
        dryRun: flags.dryRun,
        adoptSession: flags.adoptSession,
      })
      if (jsonMode({ json: flags.json, tty: Boolean(process.stdout.isTTY) })) emitJson(result)
      else process.stdout.write(formatSummary(result))
      return 0
    } catch (e) {
      process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`)
      return 1
    }
  }

  const json = jsonMode({ json: flags.json, tty: flags.text || Boolean(process.stdout.isTTY) })
  if (process.env.WA_AUTOSTART !== "0") {
    const { ensureHub } = await import("./daemon.ts")
    await ensureHub()
  }
  const client = clientFor(flags)
  try {
    switch (cmd) {
      case "status": {
        const res = await fetchStatus(client)
        if (json) emitJson(res)
        else renderStatus(res)
        break
      }
      case "chats": {
        const params: Record<string, unknown> = {}
        if (flags.limit !== undefined) params.limit = flags.limit
        const res = rows(await client.call("chats", params))
        if (json) emitJson(res)
        else renderChats(res)
        break
      }
      case "read": {
        const chat = pos[1]
        if (!chat) throw new HubError("bad_request", "usage: wa read <chat> [--limit <n>] [--before <id>]")
        const params: Record<string, unknown> = { chat }
        if (flags.limit !== undefined) params.limit = flags.limit
        if (flags.before !== undefined) params.before = flags.before
        const res = rows(await client.call("read", params))
        if (json) emitJson(res)
        else renderMessages(res)
        break
      }
      case "search": {
        const query = pos[1]
        if (!query) throw new HubError("bad_request", "usage: wa search <query> [--chat <chat>] [--limit <n>]")
        const params: Record<string, unknown> = { query }
        if (flags.chat !== undefined) params.chat = flags.chat
        if (flags.limit !== undefined) params.limit = flags.limit
        const res = rows(await client.call("search", params))
        if (json) emitJson(res)
        else renderMessages(res)
        break
      }
      case "watch": {
        await runWatch(client, flags)
        break
      }
      case "draft": {
        const sub = pos[1]
        if (sub === "put") {
          const chat = pos[2]
          const text = pos[3]
          if (!chat || !text) throw new HubError("bad_request", "usage: wa draft put <chat> <text> [--reply-to <id>] [--note <text>]")
          const params: Record<string, unknown> = { chat, text }
          if (flags.replyTo !== undefined) params.replyTo = flags.replyTo
          if (flags.note !== undefined) params.note = flags.note
          const res = await client.call("draft.put", params)
          if (json) emitJson(res)
          else renderDrafts([record(res)])
        } else if (sub === "list") {
          const params: Record<string, unknown> = {}
          if (flags.chat !== undefined) params.chat = flags.chat
          const res = rows(await client.call("draft.list", params))
          if (json) emitJson(res)
          else renderDrafts(res)
        } else if (sub === "discard") {
          const id = pos[2]
          if (!id) throw new HubError("bad_request", "usage: wa draft discard <id>")
          const res = await client.call("draft.discard", { id })
          if (json) emitJson(res)
          else renderDrafts([record(res)])
        } else {
          throw new HubError("bad_request", "usage: wa draft put|list|discard ...")
        }
        break
      }
      case "send": {
        const chat = pos[1]
        const text = pos[2]
        if (!chat || !text) throw new HubError("bad_request", "usage: wa send <chat> <text> [--reply-to <id>]")
        const params: Record<string, unknown> = { chat, text }
        if (flags.replyTo !== undefined) params.replyTo = flags.replyTo
        const res = await client.call("send", params)
        if (json) emitJson(res ?? { sent: true })
        else process.stdout.write("sent\n")
        break
      }
      case "token": {
        if (pos[1] !== "create") throw new HubError("bad_request", "usage: wa token create [--profile <name>]")
        const profile = flags.profile ?? process.env.WA_PROFILE
        if (!profile) throw new HubError("bad_request", "token create requires --profile <name>")
        const res = record(await client.call("token.create", { profile }))
        if (json) emitJson(res)
        else renderToken(res)
        break
      }
      default:
        throw new HubError("bad_request", `unknown command ${JSON.stringify(cmd)}\n${HELP}`)
    }
    return process.exitCode ?? 0
  } finally {
    client.close()
  }
}

export function main(argv: string[] = process.argv.slice(2)): void {
  run(argv)
    .then((code) => {
      if (code !== 0) process.exitCode = code
    })
    .catch((e: unknown) => {
      const err = isHubError(e) ? e : new HubError("internal", e instanceof Error ? e.message : String(e))
      process.stderr.write(`error: ${err.message}\n`)
      process.exitCode = err.exitCode
    })
}

// Allow `node hub/src/cli/main.ts ...` as well as the scriptc-compiled binary.
const invokedAs = process.argv[1] ?? ""
if (invokedAs.endsWith("main.ts") || !invokedAs.endsWith(".ts")) {
  main()
}
