// The command center: the one place every command lives.
//
// The TUI's keyboard is deliberately small, so anything that is not a
// keystroke is a command here. The dialog is drawn like opencode's: a
// centered panel, a search line on top, and one row per command with its
// shortcut on the right.
//
// A command carries the id it runs (a keymap action, or a command that only
// exists here), the label the user reads, and the keys that already run it.

import type { ActionId, Keymap } from "./keymap.ts"
import type { ChatView, DraftView, MessageView } from "./model.ts"

/** One command in the command center. */
export interface Command {
  /** The action or palette command the command runs. */
  action: string
  /** The keymap action the command runs, when it is one. */
  actionId?: ActionId
  /** The label of the command, in the locale of the caller. */
  label: string
  /** The description shown next to the title. */
  description: string
  /** The words that find the command, besides its label. */
  keywords: string
  /** The keys that already run the command; shown next to the label, "" when none. */
  keys: string
  /** Contextual relevance, ahead of the MRU memory when the query is empty. */
  suggested?: boolean
}

/** The message the composer is answering. */
export interface ReplyTarget {
  chat: string
  messageId: string
  senderName: string
  preview: string
}

/**
 * What the command center may know about the app right now. Commands decide
 * their own availability from this small snapshot; they never reach into the
 * TUI controller.
 */
export interface CommandContext {
  pane: "list" | "thread" | "composer" | "other"
  mode: string
  /** The chat commands should act on: highlighted in the list, open elsewhere. */
  chat: ChatView | null
  /** A highlighted section header, when the list cursor is on one. */
  sectionId: string | null
  /** The transcript the transcript-focused commands may act on. */
  messages: readonly MessageView[]
  cursorId: string
  selectedIds: readonly string[]
  selectionCount: number
  replyTarget: ReplyTarget | null
  draft: DraftView | null
  connected: boolean
  canSend: boolean
}

export type CommandPredicate = (context: CommandContext) => boolean

/** The command the center opens on, and the one the cursor is on. */
export interface CommandCenterState {
  /** What the user has typed. */
  query: string
  /** The index of the highlighted command among the matches. */
  index: number
  /** The commands the query leaves out. */
  hidden: boolean
}

/** The command center's state when it opens. */
export function emptyCommandCenter(): CommandCenterState {
  return { query: "", index: 0, hidden: false }
}

/**
 * The commands that match the query.
 *
 * A simple case-insensitive substring match over the label, description and
 * keywords.
 */
export function commandCenterMatches(commands: Command[], query: string): Command[] {
  if (query === "") return commands
  const needle = query.toLowerCase()
  return commands.filter((command) =>
    command.label.toLowerCase().includes(needle)
    || command.description.toLowerCase().includes(needle)
    || command.keywords.toLowerCase().includes(needle),
  )
}

/** A command the palette offers: its id, and the English line shown under the label. */
export interface CommandSpec {
  id: string
  description: string
  /** The keymap action this command is, when it is one; its keys show on the row. */
  actionId?: ActionId
  /** Hidden when this returns false; unavailable commands cannot be found either. */
  when?: CommandPredicate
  /** The action id whose catalog label the command shows when it changes with context (pin/unpin). */
  labelKey?: (context: CommandContext) => string
  /** Extra searchable words when they change with context. */
  keywords?: string | ((context: CommandContext) => string)
  /** Floats the command into Suggested when the context makes it likely. */
  suggested?: CommandPredicate
}

/** Sentence case: the first letter up, the rest as it is. */
function sentence(text: string): string {
  return text === "" ? text : text.charAt(0).toUpperCase() + text.slice(1)
}

/** A group of commands under one header in the command center. */
export interface CommandSection {
  /** Which section this is; the caller maps it to a title. */
  id: "suggested" | "commands"
  /** The commands of the section, in the order they draw. */
  commands: Command[]
}

/** How many commands the Suggested section offers. */
export const SUGGESTED_MAX = 3

/**
 * The sections the command center draws.
 *
 * With a query there is one section: the matches, under "commands". With an
 * empty query there are two: "suggested" holds the commands the user runs
 * most (`mru`, most recent first), filled out of `curated` to `SUGGESTED_MAX`
 * when the memory is short; "commands" holds everything else.
 */
export function commandCenterSections(
  commands: readonly Command[],
  query: string,
  mru: readonly string[],
  curated: readonly string[],
): CommandSection[] {
  if (query !== "") {
    return [{ id: "commands", commands: commandCenterMatches([...commands], query) }]
  }
  const byAction = new Map(commands.map((command) => [command.action, command]))
  const suggested: Command[] = []
  const taken = new Set<string>()
  const contextual = commands.filter((command) => command.suggested === true).map((command) => command.action)
  for (const id of [...contextual, ...mru, ...curated]) {
    if (suggested.length >= SUGGESTED_MAX) break
    const command = byAction.get(id)
    if (!command || taken.has(id)) continue
    taken.add(id)
    suggested.push(command)
  }
  const rest = commands.filter((command) => !taken.has(command.action))
  const sections: CommandSection[] = []
  if (suggested.length > 0) sections.push({ id: "suggested", commands: suggested })
  sections.push({ id: "commands", commands: rest })
  return sections
}

/**
 * The commands of the command center.
 *
 * The label of a command is the localized catalog text of its id, so the
 * command center speaks the user's language and the keymap stays the one
 * source of truth for the keys: a command whose id is a keymap action shows
 * the keys that already run it, a palette-only command shows none.
 */
export function commandCenterCommands(
  keymap: Keymap,
  specs: readonly CommandSpec[],
  context: CommandContext,
  label: (id: string) => string,
  keywords: (id: string) => string,
): Command[] {
  const out: Command[] = []
  for (const spec of specs) {
    if (spec.when !== undefined && !spec.when(context)) continue
    const bound = spec.actionId === undefined ? [] : keymap.bindings[spec.actionId]
    out.push({
      action: spec.id,
      actionId: spec.actionId,
      label: sentence(label(spec.labelKey ? spec.labelKey(context) : spec.id)),
      description: sentence(spec.description),
      keywords: (typeof spec.keywords === "function" ? spec.keywords(context) : spec.keywords ?? keywords(spec.id)).toLowerCase(),
      keys: bound.length > 0 ? bound.join(", ") : "",
      suggested: spec.suggested?.(context) === true,
    })
  }
  return out
}
