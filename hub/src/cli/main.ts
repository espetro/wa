// `wa` entry point: every subcommand is a thin client of the hub daemon.

import { asHealth, fetchStatus } from "./status.ts"
import { HubClient, HubError, isHubError } from "./hubclient.ts"
import { resolveAccount } from "./account.ts"
import type { AccountFlags } from "./account-command.ts"
import { readRawStatus, shapeStatus } from "../status.ts"
import { waVersion } from "../version.ts"
import { DEFAULT_PROFILE } from "./paths.ts"
import {
  emitJson,
  jsonMode,
  renderChats,
  renderDrafts,
  renderMessages,
  renderQueue,
  renderStatus,
  renderToken,
} from "./output.ts"

const HELP = `wa — WhatsApp hub client

Usage:
  wa [--profile <name>] [--json | --text] <command> [args]

Commands:
  status                        client health: logged in, connected, syncing, or what is wrong (--json for JSON)
  account create|list|select|update|delete|status
                                the accounts a client acts as: an agent account
                                may read and draft, only the human account sends
  chats [--limit <n>]           list chats
  read <chat> [--limit <n>] [--before <id>]   read messages
  search <query> [--chat <chat>] [--limit <n>]  search messages
  watch [--events <a,b>]        stream NDJSON events to stdout
  draft put <chat> <text> [--reply-to <id>] [--note <text>]
  draft list [--chat <chat>]    list pending drafts
  draft discard <id>            discard a draft
  send <chat> <text> [--reply-to <id>] [--note <text>] [--send-after <unix>]
                                send, or queue when the surface is read-only
  queue list [--chat <chat>] [--label <label>]
                                list queued messages
  queue cancel <id>             cancel a queued message
  queue send <id>               send a queued message now (rw surfaces only)
  token create [--profile <name>]             create an agent token
  token list                                   the tokens this machine has minted
  token revoke <id>                            revoke an agent token
  pair [--code|--qr] [--phone +NN...] [--force]   pair this device (one-time wizard)
  doctor [--bundle <dir>] [--repair]      PII-scrubbed diagnostics
  version                        print the version of this wa
  mcp                           MCP server over stdio
  daemon run|start|stop|status|restart
                                  manage the hub daemon. "restart" stops the
                                  daemon and starts it again.
  sidecar status|start|stop|restart
                                  inspect, start, stop or restart the embedded
                                  WhatsApp sidecar. "restart" stops it,
                                  (optionally upgrades it), starts it and
                                  verifies it; an upgrade that fails is rolled
                                  back. Flags: --binary <path> --dry-run
                                  --force --verify-timeout <s> --stop-timeout <s>
  migrate [--from dir] [--dry-run] [--force]
                                  copy a legacy whatsapp-tui session into wa
  import nchat [--from dir] [--out path] [--dry-run] [--adopt-session]
                                  adopt nchat keys/theme/app config and sessions
  tui                           interactive terminal UI
`

const HUB_COMMANDS: ReadonlySet<string> = new Set(["status", "chats", "read", "search", "watch", "draft", "send", "queue", "token"])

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
  repair?: boolean
  from?: string
  out?: string
  dryRun: boolean
  binary?: string
  verifyTimeout?: number
  stopTimeout?: number
  adoptSession: boolean
  help: boolean
  /** Chats an account may read. */
  readChat?: string[]
  /** The window an account may read, like 30d. */
  readWindow?: string
  /** The fields an account may read. */
  readField?: string[]
  /** Chats an account may draft in. */
  draftChat?: string[]
  /** The user answered that the account may send. */
  maySend: boolean
  /** Send after a delay in seconds (for scheduling). */
  sendAfter?: number
  /** The queue label to filter by. */
  label?: string
}

function parseFlags(args: string[]): { flags: Flags; pos: string[] } {
  const flags: Flags = { json: false, text: false, help: false, dryRun: false, adoptSession: false, maySend: false }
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
    else if (a === "--repair") flags.repair = true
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
    else if (a === "--read-chat") flags.readChat = [...(flags.readChat ?? []), next()]
    else if (a === "--read-window") flags.readWindow = next()
    else if (a === "--read-field") flags.readField = [...(flags.readField ?? []), next()]
    else if (a === "--draft-chat") flags.draftChat = [...(flags.draftChat ?? []), next()]
    else if (a === "--may-send") flags.maySend = true
    else if (a === "--label") flags.label = next()
    else if (a === "--send-after") {
      const n = Number(next())
      if (!Number.isFinite(n) || n < 0) throw new HubError("bad_request", "--send-after must be a non-negative number of seconds")
      flags.sendAfter = n
    }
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
  // One notion of the account a client acts as: the flag, then WA_PROFILE,
  // then the selected account, then the human one.
  const profile = resolveAccount(flags.profile)
  return new HubClient({ profile, surface: "cli" })
}

/** The account flags, in the shape the account commands take them. */
function accountFlags(flags: Flags): AccountFlags {
  return {
    profile: flags.profile,
    json: flags.json,
    text: flags.text,
    readChat: flags.readChat,
    readWindow: flags.readWindow,
    readField: flags.readField,
    draftChat: flags.draftChat,
    maySend: flags.maySend,
  }
}

async function runWatch(client: HubClient, flags: Flags): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve()
    }
    const onSignal = () => {
      client.close()
      finish()
    }
    const cleanup = () => {
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
    }
    // Install the handlers before the subscribe round-trip. A hub can push
    // events in the same chunk as the subscribe ack, and an interrupt that
    // arrives while those first events are still being written must still
    // exit cleanly instead of killing the process.
    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    client.onClose((err) => {
      if (process.exitCode === 0 || (err instanceof Error && err.message === "client closed")) finish()
      else finish(err)
    })
    client.subscribe(flags.events, (ev) => {
      emitJson(ev)
    }).catch((err: unknown) => finish(err instanceof Error ? err : new Error(String(err))))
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
    const { runDaemon, restartDaemon } = await import("./daemon.ts")
    if (pos[1] === "restart") return restartDaemon()
    return runDaemon(pos.slice(1))
  }
  if (cmd === "sidecar") {
    const sub = pos[1]
    if (sub !== "status" && sub !== "start" && sub !== "stop" && sub !== "restart") {
      process.stderr.write(
        "usage: wa sidecar status|start|stop|restart [--binary <path>] [--dry-run] [--force]\n",
      )
      return 2
    }
    const asJson = jsonMode({ json: flags.json, tty: flags.text || Boolean(process.stdout.isTTY) })
    if (sub === "start" || sub === "stop") {
      const sc = await import("./sidecar.ts")
      const r = sub === "start" ? await sc.startSidecar() : await sc.stopSidecar()
      if (asJson) emitJson({ ok: r.code === 0, action: sub, message: r.message.trim() })
      else process.stdout.write(r.message)
      return r.code
    }
    const sc = await import("./sidecar-restart.ts")
    if (sub === "status") {
      const st = await sc.sidecarStatus()
      if (asJson) emitJson(st)
      else process.stdout.write(sc.renderStatusText(st))
      // A stopped sidecar is not an error of the command, but the caller has to
      // know: the exit code says the sidecar is not there.
      return st.endpointLive ? 0 : 3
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
  if (cmd === "account" || (cmd === "token" && pos[1] !== "create")) {
    // One dynamic import for both: the account commands are the only ones that
    // need the daemon helpers, and a dynamic import keeps them out of the
    // path of every other command.
    const mod = await import("./account-command.ts")
    return cmd === "account"
      ? mod.runAccountCommand(pos.slice(1), accountFlags(flags))
      : mod.runTokenCommand(pos.slice(1), accountFlags(flags))
  }
  if (cmd === "mcp") {
    const { runMcp } = await import("./mcp.ts")
    return runMcp(flags.profile)
  }
  if (cmd === "version") {
    process.stdout.write(`wa ${waVersion()}\n`)
    return 0
  }
  if (cmd === "pair" || cmd === "doctor") {
    const { pairCommand, doctorCommand } = await import("../onboard/commands.ts")
    return cmd === "pair" ? pairCommand(flags) : doctorCommand(flags)
  }
  if (cmd === "migrate") {
    const { migrateFromWhatsappTui, formatMigrateResult } = await import("../onboard/migrate.ts")
    try {
      const result = migrateFromWhatsappTui({
        from: flags.from,
        force: flags.force,
        dryRun: flags.dryRun,
      })
      if (jsonMode({ json: flags.json, tty: Boolean(process.stdout.isTTY) })) emitJson(result)
      else process.stdout.write(formatMigrateResult(result))
      return 0
    } catch (e) {
      process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`)
      return 1
    }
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

  if (!HUB_COMMANDS.has(cmd)) {
    throw new HubError("bad_request", `unknown command ${JSON.stringify(cmd)}\n${HELP}`)
  }

  // --text forces the human-readable output even when stdout is a pipe.
  const json = jsonMode({ json: flags.json, tty: flags.text || Boolean(process.stdout.isTTY) })
  if (process.env.WA_AUTOSTART !== "0") {
    const { ensureHub } = await import("./daemon.ts")
    await ensureHub()
  }
  if (cmd === "token" && pos[1] === "create") {
    // The person at the keyboard mints the tokens: the flag names the account
    // the token is for, not who acts. A session that acts as an agent account
    // may not mint one.
    const profile = flags.profile ?? process.env.WA_PROFILE
    if (!profile) throw new HubError("bad_request", "token create requires --profile <name>")
    const acting = process.env.WA_PROFILE
    if (acting && acting !== DEFAULT_PROFILE) {
      throw new HubError(
        "denied",
        `the account ${JSON.stringify(acting)} may not mint tokens: the human mints them`,
      )
    }
    const minter = new HubClient({ profile: DEFAULT_PROFILE })
    try {
      const res = record(await minter.call("token.create", { profile }))
      if (json) emitJson(res)
      else renderToken(res)
    } finally {
      minter.close()
    }
    return process.exitCode ?? 0
  }
  const client = clientFor(flags)
  try {
    switch (cmd) {
      case "status": {
        // The hub's structured health when it has it; against an older hub
        // the legacy status is shaped the same way the MCP tool shapes it.
        const raw = await fetchStatus(client)
        const res = asHealth(raw) ? raw : shapeStatus(readRawStatus(raw))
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
        if (!chat || !text) throw new HubError("bad_request", "usage: wa send <chat> <text> [--reply-to <id>] [--note <text>] [--send-after <unix>]")
        const params: Record<string, unknown> = { chat, text }
        if (flags.replyTo !== undefined) params.replyTo = flags.replyTo
        if (flags.note !== undefined) params.note = flags.note
        if (flags.sendAfter !== undefined) params.sendAfter = flags.sendAfter
        const res = await client.call("send", params)
        if (json) emitJson(res)
        else process.stdout.write("sent\n")
        break
      }
      if (cmd === "queue") {
        const sub = pos[1]
        if (sub === "list") {
          const params: Record<string, unknown> = {}
          if (flags.chat !== undefined) params.chat = flags.chat
          if (flags.label !== undefined) params.label = flags.label
          const res = rows(await client.call("queue.list", params))
          if (json) emitJson(res)
          else renderQueue(res)
        } else if (sub === "cancel") {
          const id = pos[2]
          if (!id) throw new HubError("bad_request", "usage: wa queue cancel <id>")
          const res = await client.call("queue.cancel", { id })
          if (json) emitJson(res)
          else process.stdout.write(`cancelled ${id}\n`)
        } else if (sub === "send") {
          const id = pos[2]
          if (!id) throw new HubError("bad_request", "usage: wa queue send <id>")
          const res = await client.call("queue.send", { id })
          if (json) emitJson(res)
          else process.stdout.write("sent\n")
        } else {
          throw new HubError("bad_request", "usage: wa queue list|send|cancel ...")
        }
        break
      }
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
