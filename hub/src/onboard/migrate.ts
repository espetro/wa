// `wa migrate`: explicit, opt-in copy of a legacy whatsapp-tui session into
// wa's own state directory. Never runs automatically.
//
// Copies `session.db` (whatsmeow device keys) and, when present,
// `session_meta.db` (chat/message metadata) into wa's state dir. Refuses to
// overwrite an existing wa session unless `--force` is passed, and never
// deletes or modifies the source files.

import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import { chmodSecure } from "../platform.ts"
import { dirname, join } from "node:path"
import { legacySessionDbPath, sessionDbPath } from "../onboard/onboard.ts"
import { stateDir } from "../cli/paths.ts"

export interface MigrateOptions {
  from?: string
  force?: boolean
  dryRun?: boolean
}

export interface MigrateResult {
  copied: { source: string; target: string }[]
  skipped: { source: string; reason: string }[]
  dryRun: boolean
}

export function migrateFromWhatsappTui(opts: MigrateOptions = {}): MigrateResult {
  const srcDir = opts.from ?? dirname(legacySessionDbPath())
  const destDir = stateDir()
  const destSession = sessionDbPath()
  const destMeta = `${destSession}_meta.db`
  const dryRun = opts.dryRun === true

  const result: MigrateResult = { copied: [], skipped: [], dryRun }
  const candidates: [string, string][] = [
    [join(srcDir, "session.db"), destSession],
    [join(srcDir, "session.db-wal"), `${destSession}-wal`],
    [join(srcDir, "session.db-shm"), `${destSession}-shm`],
    [join(srcDir, "session_meta.db"), destMeta],
    [join(srcDir, "session_meta.db-wal"), `${destMeta}-wal`],
    [join(srcDir, "session_meta.db-shm"), `${destMeta}-shm`],
  ]

  for (const [source, target] of candidates) {
    if (!existsSync(source) || statSync(source).size === 0) continue
    if (existsSync(target) && !opts.force) {
      result.skipped.push({ source, reason: `target exists: ${target} (pass --force to overwrite)` })
      continue
    }
    if (!dryRun) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      copyFileSync(source, target)
      try {
        chmodSecure(target, 0o600)
      } catch {}
    }
    result.copied.push({ source, target })
  }
  return result
}

export function formatMigrateResult(r: MigrateResult): string {
  const lines: string[] = []
  lines.push(`wa migrate${r.dryRun ? " (dry run)" : ""}`)
  for (const c of r.copied) lines.push(`  ${r.dryRun ? "would copy" : "copied"} ${c.source} -> ${c.target}`)
  for (const s of r.skipped) lines.push(`  skipped ${s.source}: ${s.reason}`)
  if (r.copied.length === 0 && r.skipped.length === 0) {
    lines.push("  no whatsapp-tui session files found")
  } else {
    lines.push("  source files were left untouched; run `wa daemon stop` before starting wa")
  }
  return lines.join("\n") + "\n"
}
