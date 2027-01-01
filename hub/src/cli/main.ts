// `wa` entry point: every subcommand is a thin client of the hub daemon.
//
// Built with @cutils/cli — declarative CLI spec, generated help, typed options.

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
  renderGroupInfo,
  renderGroups,
  renderHistoryResult,
  renderMessages,
  renderParticipants,
  renderQueue,
  renderSnapshot,
  renderStatus,
  renderToken,
} from "./output.ts"
import { runAsync, command, str, num, bool, int } from "@cutils/cli"


// Shared option specs: every command that emits JSON or resolves a profile
// declares these, since @cutils/cli does not inherit parent options.
const jsonOpt = bool({ description: "output JSON" })
const textOpt = bool({ description: "force human-readable output even when stdout is a pipe" })
const profileOpt = str({ short: "p", description: "account profile to act as", env: "WA_PROFILE" })

/**
 * A value option that collects every occurrence into a list.
 *
 * @cutils/cli supports `variadic: true` on a value option, but its `str()`
 * factory does not accept the flag in its parameter type. The runtime does
 * honor it: `--read-chat a --read-chat b` yields `["a", "b"]`, and an absent
 * option yields `[]`. The cast is here so the option stays typed as a string
 * option with the variadic flag the parser reads.
 */
function listOpt(description: string): ReturnType<typeof str> & { variadic: true } {
  // The spec is built in one literal, in the order the library's OptionSpec
  // declares, so the key order is the same under Node and native.
  const base = str({ description })
  return {
    schema: base.schema,
    flag: base.flag,
    optionalValue: base.optionalValue,
    variadic: true,
    negatable: base.negatable,
    short: base.short,
    env: base.env,
    hidden: base.hidden,
    default: base.default,
    description: base.description,
    metavar: base.metavar,
  }
}

// Global flags extracted from argv before the first command token.
// These are needed because @cutils/cli does not inherit parent options to
// subcommands; we capture them here and merge them into handler opts.
// Only keys that were explicitly set on the command line are present, so a
// root --json does not override a leaf's own --text (and vice versa).
interface GlobalFlags { json?: boolean; text?: boolean; profile?: string }
let rootGlobals: GlobalFlags = {}

// @cutils/cli's runAsync() always resolves 0 — a handler's return value is
// discarded.  Wrap every handler so its numeric return value is captured in
// process.exitCode; handlers that return undefined (or a non-number) are
// treated as exit code 0.  Global flags (--json/--text/--profile) parsed
// before the first command token are merged into the handler's opts so that
// every leaf sees them even though the library does not inherit them.
function wrapHandlers(node: unknown): void {
  const def = node as { handler?: unknown; commands?: Record<string, unknown> }
  if (typeof def.handler === "function") {
    const original = def.handler as (opts: unknown, args: unknown[]) => unknown
    def.handler = async (opts: unknown, args: unknown[]) => {
      // The leaf's own flags win; the root flags only fill in what the leaf
      // did not set.  @cutils/cli does not inherit parent options, so this
      // is how `wa --json status` reaches the status handler.
      const leaf = (opts ?? {}) as Record<string, unknown>
      const merged: Record<string, unknown> = { ...leaf }
      for (const [key, value] of Object.entries(rootGlobals)) {
        if (leaf[key] === undefined || leaf[key] === false) merged[key] = value
      }
      const result = await original(merged, args)
      const code = typeof result === "number" ? result : 0
      process.exitCode = code
      return code
    }
  }
  if (def.commands !== undefined && typeof def.commands === "object") {
    for (const child of Object.values(def.commands)) {
      wrapHandlers(child)
    }
  }
}

const HUB_COMMANDS = [
  "status", "chats", "read", "search", "watch", "draft", "send", "queue", "token",
  "refresh", "backfill"
]

interface GlobalOpts {
  profile?: string
  json?: boolean
  text?: boolean
}

function clientFor(profile?: string): HubClient {
  const p = resolveAccount(profile)
  return new HubClient({ profile: p, surface: "cli" })
}

function accountFlags(opts: GlobalOpts): AccountFlags {
  return {
    profile: opts.profile,
    json: opts.json ?? false,
    text: opts.text ?? false,
    readChat: undefined,
    readWindow: undefined,
    readField: undefined,
    draftChat: undefined,
    maySend: false,
  }
}

async function runWatch(client: HubClient, events?: string[]): Promise<void> {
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
    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
    client.onClose((err) => {
      if (process.exitCode === 0 || (err instanceof Error && err.message === "client closed")) finish()
      else finish(err)
    })
    client.subscribe(events, (ev) => emitJson(ev)).catch((err: unknown) => finish(err instanceof Error ? err : new Error(String(err))))
  })
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : []
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function ensureHubIfNeeded(): Promise<void> {
  if (process.env.WA_AUTOSTART !== "0") {
    return import("./daemon.ts").then(({ ensureHub }) => { ensureHub(); return undefined; })
  }
  return Promise.resolve()
}

/** The usage line for a hub command when its required args are missing. */
function usageFor(cmd: string, args: Record<string, unknown>): string | null {
  switch (cmd) {
    case "read":
      return args.chat ? null : "usage: wa read <chat> [--limit <n>] [--before <id>]"
    case "search":
      return args.query ? null : "usage: wa search <query> [--chat <chat>] [--limit <n>]"
    case "backfill":
      return args.chat ? null : "usage: wa backfill <chat> [--count <n>] [--no-wait]"
    case "draft": {
      const sub = args.sub
      if (sub === "put") {
        return args.chat && args.text ? null : "usage: wa draft put <chat> <text> [--reply-to <id>] [--note <text>]"
      }
      if (sub === "discard") return args.id ? null : "usage: wa draft discard <id>"
      return null
    }
    case "send":
      return args.chat && args.text ? null : "usage: wa send <chat> <text> [--reply-to <id>] [--note <text>] [--send-after <unix>]"
    case "queue": {
      const sub = args.sub
      if (sub === "cancel") return args.id ? null : "usage: wa queue cancel <id>"
      if (sub === "send") return args.id ? null : "usage: wa queue send <id>"
      return null
    }
    case "token": {
      if (args.sub === "create") return args.profile ? null : "usage: wa token create [--profile <name>]"
      return null
    }
    case "group.info":
      return args.group ? null : "usage: wa group info <group>"
    case "group.participants":
      return args.group ? null : "usage: wa group participants <group>"
    case "snapshot.export":
      return args.out ? null : "usage: wa snapshot export --out <dir>"
    case "snapshot.import":
      return args.dir ? null : "usage: wa snapshot import <dir>"
    default:
      return null
  }
}

/**
 * The output shape of a sidecar command.
 *
 * The shape follows the terminal the way every other hub command does: JSON
 * when stdout is a pipe, the human-readable form when it is a terminal,
 * unless --text or --json says otherwise.
 */
function sidecarAsJson(json: boolean | undefined, text: boolean | undefined): boolean {
  return jsonMode({ json: json ?? false, tty: (text ?? false) || Boolean(process.stdout.isTTY) })
}

async function handleHubCommands(
  cmd: string,
  args: Record<string, unknown>,
  profile?: string,
  json?: boolean,
  text?: boolean
): Promise<number> {
  // The usage errors come first, before any hub work, so a bad invocation
  // never touches the daemon.
  const usage = usageFor(cmd, args)
  if (usage !== null) {
    process.stderr.write(usage + "\n")
    return 1
  }
  await ensureHubIfNeeded()
  const client = clientFor(profile)
  // The output shape follows the terminal: JSON when stdout is a pipe, the
  // human-readable form when it is a terminal, unless --text or --json says
  // otherwise.
  const asJson = jsonMode({ json: json ?? false, tty: text || Boolean(process.stdout.isTTY) })
  try {
    switch (cmd) {
      case "status": {
        const raw = await fetchStatus(client)
        const res = asHealth(raw) ? raw : shapeStatus(readRawStatus(raw))
        if (asJson) emitJson(res)
        else renderStatus(res)
        break
      }
      case "chats": {
        const params: Record<string, unknown> = {}
        if (args.limit !== undefined) params.limit = args.limit
        const res = rows(await client.call("chats", params))
        if (asJson) emitJson(res)
        else renderChats(res)
        break
      }
      case "groups": {
        const params: Record<string, unknown> = {}
        if (args.limit !== undefined) params.limit = args.limit
        const res = rows(await client.call("groups", params))
        if (asJson) emitJson(res)
        else renderGroups(res)
        break
      }
      case "group.info": {
        const res = record(await client.call("group.info", { group: args.group }))
        if (asJson) emitJson(res)
        else renderGroupInfo(res)
        break
      }
      case "group.participants": {
        const res = rows(await client.call("group.participants", { group: args.group }))
        if (asJson) emitJson(res)
        else renderParticipants(res)
        break
      }
      case "snapshot.export": {
        const params: Record<string, unknown> = {}
        if (args.out !== undefined) params.out = args.out
        const res = record(await client.call("snapshot.export", params))
        if (asJson) emitJson(res)
        else renderSnapshot(res)
        break
      }
      case "snapshot.import": {
        const res = record(await client.call("snapshot.import", { dir: args.dir }))
        if (asJson) emitJson(res)
        else renderSnapshot(res)
        break
      }
      case "auth.logout": {
        const res = record(await client.call("auth.logout", {}))
        if (asJson) emitJson(res)
        else if (res.local_only === true) process.stdout.write("unlinked on this device only; remove the device on your phone\n")
        else process.stdout.write("unlinked\n")
        break
      }
      case "read": {
        const params: Record<string, unknown> = { chat: args.chat }
        if (args.limit !== undefined) params.limit = args.limit
        if (args.before !== undefined) params.before = args.before
        const res = rows(await client.call("read", params))
        if (asJson) emitJson(res)
        else renderMessages(res)
        break
      }
      case "search": {
        const params: Record<string, unknown> = { query: args.query }
        if (args.chat !== undefined) params.chat = args.chat
        if (args.limit !== undefined) params.limit = args.limit
        const res = rows(await client.call("search", params))
        if (asJson) emitJson(res)
        else renderMessages(res)
        break
      }
      case "refresh": {
        const params: Record<string, unknown> = {}
        if (args.chats !== undefined) params.chats = args.chats
        if (args.messagesPerChat !== undefined) params.messagesPerChat = args.messagesPerChat
        params.wait = args.noWait !== true
        const res = record(await client.call("refresh", params))
        if (asJson) emitJson(res)
        else renderHistoryResult(res)
        break
      }
      case "backfill": {
        const params: Record<string, unknown> = { chat: args.chat }
        if (args.count !== undefined) params.count = args.count
        params.wait = args.noWait !== true
        const res = record(await client.call("backfill", params))
        if (asJson) emitJson(res)
        else renderHistoryResult(res)
        break
      }
      case "watch": {
        await runWatch(client, typeof args.events === "string" ? args.events.split(",").filter(Boolean) : undefined)
        break
      }
      case "draft": {
        const sub = args.sub
        if (sub === "put") {
          const params: Record<string, unknown> = { chat: args.chat, text: args.text }
          if (args.replyTo !== undefined) params.replyTo = args.replyTo
          if (args.note !== undefined) params.note = args.note
          const res = await client.call("draft.put", params)
          if (asJson) emitJson(res)
          else renderDrafts([record(res)])
        } else if (sub === "list") {
          const params: Record<string, unknown> = {}
          if (args.chat !== undefined) params.chat = args.chat
          const res = rows(await client.call("draft.list", params))
          if (asJson) emitJson(res)
          else renderDrafts(res)
        } else if (sub === "discard") {
          const res = await client.call("draft.discard", { id: args.id })
          if (asJson) emitJson(res)
          else renderDrafts([record(res)])
        }
        break
      }
      case "send": {
        const params: Record<string, unknown> = { chat: args.chat, text: args.text }
        if (args.replyTo !== undefined) params.replyTo = args.replyTo
        if (args.note !== undefined) params.note = args.note
        if (args.sendAfter !== undefined) params.sendAfter = args.sendAfter
        const res = await client.call("send", params)
        if (asJson) emitJson(res)
        else process.stdout.write("sent\n")
        break
      }
      case "queue": {
        const sub = args.sub
        if (sub === "list") {
          const params: Record<string, unknown> = {}
          if (args.chat !== undefined) params.chat = args.chat
          if (args.label !== undefined) params.label = args.label
          const res = rows(await client.call("queue.list", params))
          if (asJson) emitJson(res)
          else renderQueue(res)
        } else if (sub === "cancel") {
          const res = await client.call("queue.cancel", { id: args.id })
          if (asJson) emitJson(res)
          else process.stdout.write(`cancelled ${args.id}\n`)
        } else if (sub === "send") {
          const res = await client.call("queue.send", { id: args.id })
          if (asJson) emitJson(res)
          else process.stdout.write("sent\n")
        }
        break
      }
      case "token": {
        if (args.sub === "create") {
          const profile = args.profile ?? process.env.WA_PROFILE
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
            if (asJson) emitJson(res)
            else renderToken(res)
          } finally {
            minter.close()
          }
        }
        break
      }
    }
    return 0
  } catch (e) {
    const err = isHubError(e) ? e : new HubError("internal", e instanceof Error ? e.message : String(e))
    process.stderr.write(`error: ${err.message}\n`)
    return err.exitCode
  } finally {
    client.close()
  }
}

const program = {
  name: "wa",
  version: waVersion(),
  description: "WhatsApp hub client",
  options: {
    profile: str({ short: "p", description: "account profile to act as", env: "WA_PROFILE" }),
    json: bool({ description: "output JSON" }),
    text: bool({ description: "force human-readable output even when stdout is a pipe" }),
  },
  commands: {
    status: command("client health: logged in, connected, syncing, or what is wrong", {
      options: { json: jsonOpt, text: textOpt, profile: profileOpt },
      handler: async (opts: GlobalOpts) => {
        const code = await handleHubCommands("status", {}, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    account: command("the accounts a client acts as: an agent account may read and draft, only the human account sends", {
      commands: {
        create: command("create an agent account", {
          args: [{ name: "account", description: "the name of the account" }],
          options: {
            "read-chat": listOpt("chats it may read"),
            "read-window": str({ description: "how far back it may read, like 30d" }),
            "read-field": listOpt("fields it may read"),
            "draft-chat": listOpt("chats it may draft in"),
            "may-send": bool({ description: "let the account send (only the human account sends)" }),
            profile: profileOpt,
            json: jsonOpt,
            text: textOpt,
          },
          handler: async (opts, args) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runAccountCommand(
              ["create", (args[0] ?? "")],
              {
                profile: opts.profile,
                json: opts.json,
                text: opts.text,
                readChat: opts.readChat as string[] | undefined,
                readWindow: opts.readWindow,
                readField: opts.readField as string[] | undefined,
                draftChat: opts.draftChat as string[] | undefined,
                maySend: opts.maySend ?? false,
              }
            )
            process.exitCode = code
            return code
          },
        }),
        list: command("list accounts", {
          options: { profile: profileOpt, json: jsonOpt, text: textOpt },
          handler: async (opts) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runAccountCommand(["list"], {
              profile: opts.profile,
              json: opts.json,
              text: opts.text,
            })
            process.exitCode = code
            return code
          },
        }),
        select: command("select the active account", {
          args: [{ name: "account", description: "the account to act as" }],
          options: {
            profile: profileOpt,
            json: jsonOpt,
            text: textOpt,
          },
          handler: async (opts, args) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runAccountCommand(["select", (args[0] ?? "")], {
              profile: opts.profile,
              json: opts.json,
              text: opts.text,
            })
            process.exitCode = code
            return code
          },
        }),
        update: command("update an agent account's capabilities", {
          args: [{ name: "account", description: "the name of the account" }],
          options: {
            "read-chat": listOpt("chats it may read"),
            "read-window": str({ description: "how far back it may read, like 30d" }),
            "read-field": listOpt("fields it may read"),
            "draft-chat": listOpt("chats it may draft in"),
            "may-send": bool({ description: "let the account send (only the human account sends)" }),
            profile: profileOpt,
            json: jsonOpt,
            text: textOpt,
          },
          handler: async (opts, args) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runAccountCommand(
              ["update", (args[0] ?? "")],
              {
                profile: opts.profile,
                json: opts.json,
                text: opts.text,
                readChat: opts.readChat as string[] | undefined,
                readWindow: opts.readWindow,
                readField: opts.readField as string[] | undefined,
                draftChat: opts.draftChat as string[] | undefined,
                maySend: opts.maySend ?? false,
              }
            )
            process.exitCode = code
            return code
          },
        }),
        delete: command("delete an agent account", {
          args: [{ name: "account", description: "the name of the account" }],
          options: {
            profile: profileOpt,
            json: jsonOpt,
            text: textOpt,
          },
          handler: async (opts, args) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runAccountCommand(["delete", (args[0] ?? "")], {
              profile: opts.profile,
              json: opts.json,
              text: opts.text,
            })
            process.exitCode = code
            return code
          },
        }),
        status: command("show status of one or all accounts", {
          args: [{ name: "account", description: "the account to report on", optional: true }],
          options: {
            profile: profileOpt,
            json: jsonOpt,
            text: textOpt,
          },
          handler: async (opts, args) => {
            const mod = await import("./account-command.ts")
            const name = args[0]
            const wanted = name === undefined || name === "" ? [] : [name]
            const code = await mod.runAccountCommand(["status", ...wanted], {
              profile: opts.profile,
              json: opts.json,
              text: opts.text,
            })
            process.exitCode = code
            return code
          },
        }),
      },
    }),
    chats: command("list chats", {
      options: {
        limit: int({ description: "how many chats to return", default: 20 }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts) => {
        const code = await handleHubCommands("chats", { limit: opts.limit }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    groups: command("list groups", {
      options: {
        limit: int({ description: "how many groups to return", default: 50 }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts) => {
        const code = await handleHubCommands("groups", { limit: opts.limit }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    group: command("group details", {
      commands: {
        info: command("show group info", {
          args: [{ name: "group", description: "group JID or name", optional: true }],
          options: {
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts, args) => {
            const code = await handleHubCommands("group.info", { group: args[0] }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
        participants: command("list group participants", {
          args: [{ name: "group", description: "group JID or name", optional: true }],
          options: {
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts, args) => {
            const code = await handleHubCommands("group.participants", { group: args[0] }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
      },
    }),
    read: command("read messages from a chat", {
      args: [{ name: "chat", description: "chat id or name", optional: true }],
      options: {
        limit: int({ description: "how many messages", default: 30 }),
        before: str({ description: "read messages older than this id" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts, args) => {
        const code = await handleHubCommands("read", { chat: args[0], limit: opts.limit, before: opts.before }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    search: command("search messages", {
      args: [{ name: "query", description: "words to search for", optional: true }],
      options: {
        chat: str({ description: "restrict to one chat" }),
        limit: int({ description: "how many matches", default: 20 }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts, args) => {
        const code = await handleHubCommands("search", { query: args[0], chat: opts.chat, limit: opts.limit }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    refresh: command("ask the phone for the newest messages of recent chats", {
      options: {
        chats: int({ description: "how many recent chats (default 10, max 50)" }),
        "messages-per-chat": int({ description: "messages per chat (default 10, max 50)" }),
        "no-wait": bool({ description: "return immediately instead of waiting for the phone" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts) => {
        const code = await handleHubCommands("refresh", { chats: opts.chats, messagesPerChat: opts.messagesPerChat, noWait: opts.noWait }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    backfill: command("ask the phone for older messages in one chat", {
      args: [{ name: "chat", description: "chat id or name", optional: true }],
      options: {
        count: int({ description: "how many older messages (default 50, max 100)" }),
        "no-wait": bool({ description: "return immediately instead of waiting for the phone" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts, args) => {
        const code = await handleHubCommands("backfill", { chat: args[0], count: opts.count, noWait: opts.noWait }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    watch: command("stream NDJSON events to stdout", {
      options: {
        events: str({ description: "comma-separated event types" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts) => {
        await ensureHubIfNeeded()
        const client = clientFor(opts.profile)
        const events = opts.events ? (opts.events as string).split(",").filter(Boolean) : undefined
        await runWatch(client, events)
      },
    }),
    draft: command("draft management", {
      commands: {
        put: command("create or replace a pending draft", {
          args: [
            { name: "chat", description: "chat id or name" },
            { name: "text", description: "the draft text" },
          ],
          options: {
            "reply-to": str({ description: "message id this draft replies to" }),
            note: str({ description: "a note for the human reviewer" }),
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts, args) => {
            const code = await handleHubCommands("draft", { sub: "put", chat: args[0], text: args[1], replyTo: opts.replyTo, note: opts.note }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
        list: command("list pending drafts", {
          options: {
            chat: str({ description: "restrict to one chat" }),
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts) => {
            const code = await handleHubCommands("draft", { sub: "list", chat: opts.chat }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
        discard: command("discard a pending draft", {
          args: [{ name: "id", description: "the draft id", optional: true }],
          options: { json: jsonOpt, text: textOpt, profile: profileOpt },
          handler: async (opts, args) => {
            const code = await handleHubCommands("draft", { sub: "discard", id: args[0] }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
      },
    }),
    send: command("send a message, or queue when read-only", {
      args: [
        { name: "chat", description: "chat id or name" },
        { name: "text", description: "the message text" },
      ],
      options: {
        "reply-to": str({ description: "message id this message replies to" }),
        note: str({ description: "a note for the human reviewer" }),
        "send-after": int({ description: "schedule after delay in seconds" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts, args) => {
        const code = await handleHubCommands("send", { chat: args[0], text: args[1], replyTo: opts.replyTo, note: opts.note, sendAfter: opts.sendAfter }, opts.profile, opts.json, opts.text)

        process.exitCode = code

        return code
      },
    }),
    queue: command("manage the outbox", {
      commands: {
        list: command("list queued messages", {
          options: {
            chat: str({ description: "restrict to one chat" }),
            label: str({ description: "filter by queue label" }),
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts) => {
            const code = await handleHubCommands("queue", { sub: "list", chat: opts.chat, label: opts.label }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
        cancel: command("cancel a queued message", {
          args: [{ name: "id", description: "the queue id", optional: true }],
          options: { json: jsonOpt, text: textOpt, profile: profileOpt },
          handler: async (opts, args) => {
            const code = await handleHubCommands("queue", { sub: "cancel", id: args[0] }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
        send: command("send a queued message now (rw surfaces only)", {
          args: [{ name: "id", description: "the queue id", optional: true }],
          options: { json: jsonOpt, text: textOpt, profile: profileOpt },
          handler: async (opts, args) => {
            const code = await handleHubCommands("queue", { sub: "send", id: args[0] }, opts.profile, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
      },
    }),
    token: command("agent token management", {
      commands: {
        create: command("create an agent token", {
          options: {
            profile: str({ description: "the account the token is for", env: "WA_PROFILE" }),
            json: jsonOpt, text: textOpt,
          },
          handler: async (opts) => {
            const code = await handleHubCommands("token", { sub: "create", profile: opts.profile }, undefined, opts.json, opts.text)

            process.exitCode = code

            return code
          },
        }),
        list: command("list tokens this machine has minted", {
          options: { json: jsonOpt, text: textOpt, profile: profileOpt },
          handler: async (opts) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runTokenCommand(["list"], {
              profile: opts.profile,
              json: opts.json,
              text: opts.text,
            })
            process.exitCode = code
            return code
          },
        }),
        revoke: command("revoke an agent token", {
          args: [{ name: "id", description: "the token id", optional: true }],
          options: { json: jsonOpt, text: textOpt, profile: profileOpt },
          handler: async (opts, args) => {
            const mod = await import("./account-command.ts")
            const code = await mod.runTokenCommand(["revoke", (args[0] ?? "")], {
              profile: opts.profile,
              json: opts.json,
              text: opts.text,
            })
            process.exitCode = code
            return code
          },
        }),
      },
    }),
    snapshot: command("export or import the metadata store", {
      commands: {
        export: command("export the metadata store to a directory", {
          options: {
            out: str({ description: "output directory" }),
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts) => {
            const code = await handleHubCommands("snapshot.export", { out: opts.out }, opts.profile, opts.json, opts.text)
            process.exitCode = code
            return code
          },
        }),
        import: command("import a metadata store from a directory", {
          args: [{ name: "dir", description: "the snapshot directory", optional: true }],
          options: {
            json: jsonOpt, text: textOpt, profile: profileOpt,
          },
          handler: async (opts, args) => {
            const code = await handleHubCommands("snapshot.import", { dir: args[0] }, opts.profile, opts.json, opts.text)
            process.exitCode = code
            return code
          },
        }),
      },
    }),
    unlink: command("unlink this device from WhatsApp", {
      options: { json: jsonOpt, text: textOpt, profile: profileOpt },
      handler: async (opts) => {
        const code = await handleHubCommands("auth.logout", {}, opts.profile, opts.json, opts.text)
        process.exitCode = code
        return code
      },
    }),
    pair: command("pair this device (one-time wizard)", {
      options: {
        code: bool({ description: "use pairing code instead of QR" }),
        qr: bool({ description: "force QR even if phone is set" }),
        phone: str({ description: "phone number in E.164 format" }),
        force: bool({ description: "force re-pair even if already paired" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts) => {
        const { pairCommand } = await import("../onboard/commands.ts")
        return pairCommand({
          json: opts.json ?? false,
          code: opts.code,
          qr: opts.qr,
          phone: opts.phone,
          force: opts.force,
        })
      },
    }),
    doctor: command("PII-scrubbed diagnostics", {
      options: {
        bundle: str({ description: "output bundle directory" }),
        repair: bool({ description: "attempt repair" }),
        json: jsonOpt, text: textOpt, profile: profileOpt,
      },
      handler: async (opts) => {
        const { doctorCommand } = await import("../onboard/commands.ts")
        return doctorCommand({
          json: opts.json ?? false,
          bundle: opts.bundle,
          repair: opts.repair,
        })
      },
    }),
    version: command("print the version of this wa", {
      handler: async () => {
        process.stdout.write(`wa ${waVersion()}\n`)
      },
    }),
    mcp: command("MCP server over stdio", {
      options: { profile: profileOpt },
      handler: async (opts) => {
        const { runMcp } = await import("./mcp.ts")
        return runMcp(opts.profile)
      },
    }),
    daemon: command("manage the hub daemon", {
      commands: {
        run: command("run daemon in foreground", {
          handler: async (opts) => {
            const { runDaemon } = await import("./daemon.ts")
            return runDaemon(["run"])
          },
        }),
        start: command("start daemon in background", {
          handler: async (opts) => {
            const { runDaemon } = await import("./daemon.ts")
            return runDaemon(["start"])
          },
        }),
        stop: command("stop the daemon", {
          handler: async (opts) => {
            const { runDaemon } = await import("./daemon.ts")
            return runDaemon(["stop"])
          },
        }),
        status: command("show daemon status", {
          handler: async (opts) => {
            const { runDaemon } = await import("./daemon.ts")
            return runDaemon(["status"])
          },
        }),
        restart: command("restart the daemon", {
          handler: async (opts) => {
            const { restartDaemon } = await import("./daemon.ts")
            return restartDaemon()
          },
        }),
      },
    }),
    sidecar: command("manage the embedded WhatsApp sidecar", {
      commands: {
        status: command("show sidecar status", {
          options: { json: jsonOpt, text: textOpt },
          handler: async (opts) => {
            const sc = await import("./sidecar-restart.ts")
            const st = await sc.sidecarStatus()
            if (sidecarAsJson(opts.json, opts.text)) emitJson(st)
            else process.stdout.write(sc.renderStatusText(st))
            return st.endpointLive ? 0 : 3
          },
        }),
        start: command("start the sidecar", {
          options: { json: jsonOpt, text: textOpt },
          handler: async (opts) => {
            const sc = await import("./sidecar.ts")
            const r = await sc.startSidecar()
            if (sidecarAsJson(opts.json, opts.text)) emitJson({ ok: r.code === 0, action: "start", message: r.message.trim() })
            else process.stdout.write(r.message)
            return r.code
          },
        }),
        stop: command("stop the sidecar", {
          options: { json: jsonOpt, text: textOpt },
          handler: async (opts) => {
            const sc = await import("./sidecar.ts")
            const r = await sc.stopSidecar()
            if (sidecarAsJson(opts.json, opts.text)) emitJson({ ok: r.code === 0, action: "stop", message: r.message.trim() })
            else process.stdout.write(r.message)
            return r.code
          },
        }),
        restart: command("restart (optionally upgrade) the sidecar", {
          options: {
            binary: str({ description: "path to sidecar binary" }),
            "dry-run": bool({ description: "show what would happen" }),
            force: bool({ description: "force restart even if unhealthy" }),
            "verify-timeout": int({ description: "verification timeout in seconds" }),
            "stop-timeout": int({ description: "stop timeout in seconds" }),
            json: jsonOpt, text: textOpt,
          },
          handler: async (opts) => {
            const sc = await import("./sidecar-restart.ts")
            const r = await sc.restartSidecar({
              binary: opts.binary,
              force: opts.force,
              dryRun: opts.dryRun,
              verifyTimeoutMs: opts.verifyTimeout ? opts.verifyTimeout * 1000 : undefined,
              stopTimeoutMs: opts.stopTimeout ? opts.stopTimeout * 1000 : undefined,
            })
            if (sidecarAsJson(opts.json, opts.text)) emitJson(r)
            else process.stdout.write(sc.renderRestart(r))
            return r.ok ? 0 : r.action === "refused" ? 2 : 1
          },
        }),
      },
    }),
    migrate: command("copy a legacy whatsapp-tui session into wa", {
      options: {
        from: str({ description: "source directory" }),
        "dry-run": bool({ description: "show what would be copied" }),
        force: bool({ description: "overwrite existing wa session" }),
        json: jsonOpt, text: textOpt,
      },
      handler: async (opts) => {
        const { migrateFromWhatsappTui, formatMigrateResult } = await import("../onboard/migrate.ts")
        try {
          const result = migrateFromWhatsappTui({
            from: opts.from,
            force: opts.force,
            dryRun: opts.dryRun,
          })
          // The output shape follows the terminal: JSON when stdout is a pipe,
          // the human-readable form when it is a terminal, unless --text or
          // --json says otherwise.
          const asJson = jsonMode({ json: opts.json ?? false, tty: (opts.text ?? false) || Boolean(process.stdout.isTTY) })
          if (asJson) emitJson(result)
          else process.stdout.write(formatMigrateResult(result))
          return 0
        } catch (e) {
          process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`)
          return 1
        }
      },
    }),
    import: command("adopt nchat keys/theme/app config and sessions", {
      commands: {
        nchat: command("import nchat session", {
          options: {
            from: str({ description: "source directory" }),
            out: str({ description: "output path" }),
            "dry-run": bool({ description: "show what would be imported" }),
            "adopt-session": bool({ description: "adopt the nchat session" }),
            json: jsonOpt, text: textOpt,
          },
          handler: async (opts) => {
            const { importNchat, formatSummary } = await import("../importers/nchat.ts")
            try {
              const result = importNchat({
                from: opts.from,
                out: opts.out,
                dryRun: opts.dryRun,
                adoptSession: opts.adoptSession,
              })
              // The output shape follows the terminal: JSON when stdout is a
              // pipe, the human-readable form when it is a terminal, unless
              // --text or --json says otherwise.
              const asJson = jsonMode({ json: opts.json ?? false, tty: (opts.text ?? false) || Boolean(process.stdout.isTTY) })
              if (asJson) emitJson(result)
              else process.stdout.write(formatSummary(result))
              return 0
            } catch (e) {
              process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`)
              return 1
            }
          },
        }),
      },
    }),
    tui: command("interactive terminal UI", {
      options: { profile: profileOpt },
      handler: async (opts) => {
        const { runTui } = await import("../tui/main.ts")
        return runTui({ profile: opts.profile })
      },
    }),
  },
}

// Wrap every handler in the program so its numeric return value is captured
// in process.exitCode (runAsync always resolves 0).
wrapHandlers(program)

const ACCOUNT_SUBCOMMANDS = ["create", "list", "select", "update", "delete", "status"]

// The set of top-level commands the program knows.  Used to detect an unknown
// command before the library runs, so the error format matches what wa has
// always printed (double quotes, not the library's single quotes).
const KNOWN_COMMANDS = new Set([
  "status", "chats", "groups", "group", "read", "search", "watch",
  "draft", "send", "queue", "token", "refresh", "backfill", "account", "daemon", "sidecar",
  "migrate", "import", "tui", "mcp", "pair", "unlink", "doctor", "snapshot", "version",
  "help", "--help", "-h", "--version", "-v",
])

/**
 * Whether the argv names a top-level command wa does not know.
 *
 * The library refuses an unknown command with its own generic message that
 * uses single quotes.  wa has always used double quotes (JSON.stringify), so
 * we intercept that one case before the library runs and print the error
 * ourselves.  This must happen before any state is created on disk.
 *
 * We skip any tokens that are known flag names or that follow a value-taking
 * flag (--profile, -p).  The first remaining non-dash token is checked
 * against the known command set.
 */
function unknownTopLevelCommand(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (tok.startsWith("-")) {
      // Option that takes a value: --profile or -p consumes the next token.
      if (tok === "--profile" || tok === "-p") {
        i++
        continue
      }
      // Options with =value are consumed entirely.
      continue
    }
    // First non-option token is the potential command.
    return KNOWN_COMMANDS.has(tok) ? null : tok
  }
  // No positional token — let the library print help.
  return null
}

/**
 * Whether the argv names an account subcommand wa does not know.
 *
 * The library refuses an unknown command with its own generic usage. The
 * account command has always printed its own usage, which names every
 * subcommand it has, so that one case is handled before the library runs.
 */
function unknownAccountSubcommand(argv: string[]): boolean {
  if (argv[0] !== "account") return false
  const sub = argv[1]
  if (sub === undefined) return false
  if (sub.startsWith("-")) return false
  return !ACCOUNT_SUBCOMMANDS.includes(sub)
}

export async function run(argv: string[] = process.argv.slice(2)): Promise<number> {
  // Extract root-level global flags (--json, --text, --profile/-p) that appear
  // before the first command token.  These are not inherited by subcommands
  // in @cutils/cli, so we capture them here and make them available to
  // handler wrappers.  Only flags actually present on the command line are
  // recorded, so a root flag never overrides a leaf's own flag.
  let rootFlags: GlobalFlags = {}
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (tok === "--json") { rootFlags.json = true }
    else if (tok === "--text") { rootFlags.text = true }
    else if (tok === "--profile") { rootFlags.profile = argv[i + 1]; i++ }
    else if (tok.startsWith("--profile=")) { rootFlags.profile = tok.slice("--profile=".length) }
    else if (tok === "-p") { rootFlags.profile = argv[i + 1]; i++ }
    else if (tok.startsWith("-p") && tok.length > 2) { rootFlags.profile = tok.slice(2) }
    else break
  }
  rootGlobals = rootFlags
  if (rootFlags.profile !== undefined) {
    process.env.WA_PROFILE = rootFlags.profile
  }
  // Reject an unknown top-level command before any state is created on disk.
  // The library's own message uses single quotes; wa has always used double
  // quotes, so we intercept this one case and print the error ourselves.
  const unknown = unknownTopLevelCommand(argv)
  if (unknown !== null) {
    process.stderr.write(`error: unknown command ${JSON.stringify(unknown)}\n`)
    process.exitCode = 1
    return 1
  }
  if (unknownAccountSubcommand(argv)) {
    const mod = await import("./account-command.ts")
    const code = await mod.runAccountCommand(["__unknown__"], { json: false, text: false })
    process.exitCode = code
    return code
  }
  return runAsync(program, argv)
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