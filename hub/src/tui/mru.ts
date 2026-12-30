// The command center's memory: which commands the user runs, so the
// Suggested section can offer them again.
//
// The list is a small JSON file in the state dir (`tui-mru.json`), most
// recently used first. Entries older than the TTL are dropped on read, so a
// command the user has not touched in a day stops being suggested. The file
// is a cache of taste, not state: a missing or malformed one just means an
// empty Suggested list.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { pathContext, stateDir } from "../cli/paths.ts"

/** One command the user ran, and when. */
export interface MruEntry {
  /** The command's id, as the command center knows it. */
  id: string
  /** Unix milliseconds of the last run. */
  at: number
}

/** How long a command stays suggested after its last run. */
export const MRU_TTL_MS = 24 * 60 * 60 * 1000

/** How many commands the file keeps; the Suggested section only shows a few. */
export const MRU_MAX = 20

/** The file the MRU list lives in: `<stateDir>/tui-mru.json`. */
export function mruPath(ctx: Parameters<typeof stateDir>[0] = pathContext()): string {
  return `${stateDir(ctx)}/tui-mru.json`
}

/** The entries still inside the TTL, most recent first. */
export function mruFresh(entries: readonly MruEntry[], now: number, ttl: number = MRU_TTL_MS): MruEntry[] {
  return entries
    .filter((entry) => now - entry.at < ttl)
    .sort((a, b) => b.at - a.at)
    .slice(0, MRU_MAX)
}

/** The ids of the fresh entries, most recent first. */
export function mruIds(entries: readonly MruEntry[], now: number, ttl: number = MRU_TTL_MS): string[] {
  return mruFresh(entries, now, ttl).map((entry) => entry.id)
}

/**
 * The list after running `id`: it moves to the front, stamped `now`, and the
 * list stays within `MRU_MAX`.
 */
export function mruRecord(entries: readonly MruEntry[], id: string, now: number): MruEntry[] {
  const rest = entries.filter((entry) => entry.id !== id)
  return [{ id, at: now }, ...rest].slice(0, MRU_MAX)
}

/** The MRU file's shape. A malformed entry is dropped by `mruFresh`, not trusted. */
interface MruFile {
  commands?: MruEntry[]
}

/** Reads the MRU file; anything unreadable is an empty list. */
export function loadMru(path: string = mruPath()): MruEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    const commands = (parsed as MruFile).commands
    if (!Array.isArray(commands)) return []
    return commands.filter(
      (entry) => entry !== null && typeof entry === "object" && typeof entry.id === "string" && typeof entry.at === "number",
    )
  } catch {
    // Missing or malformed: start empty.
    return []
  }
}

/** Writes the MRU file: a temp file renamed over the old one, so a crash mid-write keeps the old list. */
export function saveMru(entries: readonly MruEntry[], path: string = mruPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, `${JSON.stringify({ version: 1, commands: entries }, null, 2)}\n`)
    renameSync(tmp, path)
  } catch {
    // A cache that cannot be written is not worth an error.
  }
}
