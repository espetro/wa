// The command center: every command the TUI has, in one list, filtered by
// what the user types.
//
// The footer shows the commands that fit the current selection; the command
// center shows all of them. A command carries the action it runs, the keys that
// already run it, and the words that find it, so the list is written in one
// place and both surfaces read the same thing.

import { type ActionId, type Keymap } from "./keymap.ts"

/** One command in the command center. */
export interface Command {
  /** The action the command runs. */
  action: ActionId
  /** The label of the command, in the locale of the caller. */
  label: string
  /** The words that find the command, besides its label. */
  keywords: string
  /** The keys that already run the command; shown next to the label. */
  keys: string
}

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
 * A command matches when the query's letters appear in its label, its action
 * name or its keywords, in order and without case. An empty query matches
 * everything.
 */
export function commandCenterMatches(commands: Command[], query: string): Command[] {
  if (query === "") return commands
  const q = query.toLowerCase()
  const out: Command[] = []
  for (const command of commands) {
    if (matches(`${command.label} ${command.action} ${command.keywords}`, q)) out.push(command)
  }
  return out
}

/** Whether the words of the query appear in the haystack, in order. */
function matches(haystack: string, query: string): boolean {
  const hay = haystack.toLowerCase()
  let at = 0
  for (const letter of query) {
    const found = hay.indexOf(letter, at)
    if (found < 0) return false
    at = found + 1
  }
  return true
}

/**
 * The commands of the command center, for the given keymap.
 *
 * The label of a command is the localized description of its action, so the
 * command center speaks the user's language and the keymap stays the one source
 * of truth for the keys.
 */
export function commandCenterCommands(keymap: Keymap, label: (action: ActionId) => string, keywords: (action: ActionId) => string): Command[] {
  const out: Command[] = []
  for (const entry of keymap.help()) {
    const action = entry.action
    out.push({
      action,
      label: label(action),
      keywords: keywords(action),
      keys: entry.keys.join(", "),
    })
  }
  return out
}
