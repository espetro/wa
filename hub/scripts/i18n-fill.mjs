// Fill the locale catalogs and keep the files in the shape the repo commits.
//
//   node scripts/i18n-fill.mjs [-- <intl-ai fill args>]
//
// intl-ai writes its catalogs with ensure_ascii off: the non-ASCII text comes
// out as raw UTF-8. The committed catalogs escape it (`\u00e9`), so a fill
// otherwise rewrites every line of every locale file and the diff drowns the
// one key that actually changed.
//
// The cassette is the other way round: it is committed with raw UTF-8. This
// script puts each file back the way the repo has it, so a fill shows the
// new keys and nothing else.
//
//   pnpm i18n:fill            # fill every key
//   pnpm i18n:fill -- --keys list.sectionPinned --regenerate

import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HUB = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const LOCALES = join(HUB, "src", "tui", "i18n", "locales")
const CASSETTE = join(HUB, "src", "tui", "i18n", "cassette.json")

/** Rewrites a JSON file with the given escaping, keeping the two-space indent. */
function rewrite(path, ensureAscii) {
  const parsed = JSON.parse(readFileSync(path, "utf8"))
  writeFileSync(path, JSON.stringify(parsed, null, 2, ensureAscii) + "\n")
}

/**
 * Puts the catalogs back in the committed shape.
 *
 * The locale files escape their non-ASCII text; the cassette keeps it raw.
 * intl-ai writes both raw, so the fix is per file.
 */
export function normalizeCatalogs() {
  for (const name of readdirSync(LOCALES)) {
    if (!name.endsWith(".json")) continue
    rewrite(join(LOCALES, name), true)
  }
  rewrite(CASSETTE, false)
}

/** Runs intl-ai fill and normalizes the catalogs afterwards. */
export function runFill(fillArgs = []) {
  let failed = false
  try {
    execFileSync("intl-ai", ["fill", ...fillArgs], {
      cwd: HUB,
      stdio: "inherit",
      env: { ...process.env, PATH: `${join(HUB, "node_modules", ".bin")}:${process.env.PATH ?? ""}` },
    })
  } catch {
    // The catalogs were still rewritten, so they are put back in shape below
    // before the failure is reported.
    failed = true
  }
  normalizeCatalogs()
  return !failed
}

// Run when invoked directly, not when imported.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const separator = args.indexOf("--")
  const fillArgs = separator >= 0 ? args.slice(separator + 1) : []
  if (!runFill(fillArgs)) process.exit(1)
}
