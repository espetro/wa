// Locale resolution: which language the TUI chrome speaks.
//
// Order of sources: explicit option, then WA_LANG, then WA_LOCALE, then the usual locale
// environment variables (LC_ALL, LC_MESSAGES, LANG), then English. The first source that
// matches a catalog wins; a source naming an unsupported language does not stop the search.
//
// Matching one requested tag against the catalogs, in order:
//   1. exact, case-insensitive, with "_" and "-" treated alike ("pt_br" is "pt-BR")
//   2. the BCP 47 lookup chain: language-script-region, language-region, language-script, language
//      ("hi-IN" falls to "hi"; "es-MX" falls to "es")
//   3. a sibling catalog of the same language, same script first ("pt-PT" gets "pt-BR",
//      "zh-Hans" and "zh-SG" get "zh-CN"); a different script is accepted as a last resort
//      ("zh-TW" and "zh-Hant" get "zh-CN": Simplified chrome reads better than English)
// Nothing matched means the next source, and finally English.

export const SOURCE_LOCALE = "en"

/** The parsed parts of a BCP 47 tag, canonically cased: language "zh", script "Hans", region "CN". */
export interface LocaleParts {
  language: string
  script?: string | undefined
  region?: string | undefined
}

/** Scripts that decide the written form. Only Chinese needs this: its region implies Simplified or Traditional. */
const LIKELY_SCRIPT: Record<string, string> = {
  zh: "Hans",
  "zh-TW": "Hant",
  "zh-HK": "Hant",
  "zh-MO": "Hant",
}

/** Splits "zh_Hans_CN.UTF-8", "ES-mx", "pt-br@euro" into canonical parts; null for "C", "POSIX" and junk. */
export function parseLocale(raw: string | undefined | null): LocaleParts | null {
  if (!raw) return null
  const base = raw.split(".")[0]?.split("@")[0]?.trim() ?? ""
  if (base === "" || base === "C" || base === "POSIX") return null
  const parts = base.replace(/_/g, "-").split("-")
  const language = parts.shift()?.toLowerCase() ?? ""
  if (!/^[a-z]{2,3}$/.test(language)) return null
  let script: string | undefined
  let region: string | undefined
  for (const part of parts) {
    if (script === undefined && region === undefined && /^[A-Za-z]{4}$/.test(part)) {
      script = part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    } else if (region === undefined && /^([A-Za-z]{2}|\d{3})$/.test(part)) {
      region = part.toUpperCase()
    } else break // variants and -u- extensions are not used for matching
  }
  return { language, script, region }
}

/** The tag text of parts: "zh-Hans-CN". */
export function formatLocale(parts: LocaleParts): string {
  return [parts.language, parts.script, parts.region].filter((part) => part !== undefined).join("-")
}

/** Normalizes "es_MX.UTF-8", "ES-mx", "es@euro" and "zh_hans_cn" to "es-MX" or "zh-Hans-CN"; null for "C", "POSIX" and junk. */
export function normalizeLocale(raw: string | undefined | null): string | null {
  const parts = parseLocale(raw)
  return parts ? formatLocale(parts) : null
}

/** The script a tag is written in: given, or implied for Chinese by its region ("zh-TW" is Hant, "zh-CN" and "zh" are Hans). */
function scriptOf(parts: LocaleParts): string | undefined {
  if (parts.script) return parts.script
  const regional = parts.region ? LIKELY_SCRIPT[`${parts.language}-${parts.region}`] : undefined
  return regional ?? LIKELY_SCRIPT[parts.language]
}

/**
 * The lookup chain for a requested tag, most specific first and ending at the bare language:
 * "zh-TW" is zh-Hant-TW, zh-TW, zh-Hant, zh; "pt-BR" is pt-BR, pt.
 */
export function fallbackChain(requested: string): string[] {
  const parts = parseLocale(requested)
  if (!parts) return []
  const script = scriptOf(parts)
  const { language, region } = parts
  const chain = [
    ...(script && region ? [`${language}-${script}-${region}`] : []),
    ...(region ? [`${language}-${region}`] : []),
    ...(script ? [`${language}-${script}`] : []),
    language,
  ]
  return [...new Set(chain)]
}

/**
 * The best supported locale for a requested one, or null: exact, then the lookup chain, then a
 * sibling catalog of the same language (same script first). Returns the supported entry as listed.
 */
export function matchLocale(requested: string, supported: readonly string[]): string | null {
  const wanted = parseLocale(requested)
  if (!wanted) return null
  const canonical = new Map<string, string>()
  for (const entry of supported) {
    const key = normalizeLocale(entry)
    if (key !== null && !canonical.has(key.toLowerCase())) canonical.set(key.toLowerCase(), entry)
  }
  for (const tag of [formatLocale(wanted), ...fallbackChain(requested)]) {
    const hit = canonical.get(tag.toLowerCase())
    if (hit !== undefined) return hit
  }
  const siblings = supported.filter((entry) => parseLocale(entry)?.language === wanted.language)
  const wantedScript = scriptOf(wanted)
  const sameScript = siblings.find((entry) => {
    const parts = parseLocale(entry)
    return parts !== null && scriptOf(parts) === wantedScript
  })
  return sameScript ?? siblings[0] ?? null
}

export interface LocaleSources {
  explicit?: string | undefined
  env?: Record<string, string | undefined>
}

/** The ordered candidates, before matching against the supported list. */
export function localeCandidates(sources: LocaleSources): string[] {
  const env = sources.env ?? {}
  const raw = [sources.explicit, env.WA_LANG, env.WA_LOCALE, env.LC_ALL, env.LC_MESSAGES, env.LANG]
  const out: string[] = []
  for (const value of raw) {
    const locale = normalizeLocale(value)
    if (locale) out.push(locale)
  }
  return out
}

/** Resolves the locale: the first candidate that has a catalog, else the source locale. */
export function resolveLocale(sources: LocaleSources, supported: readonly string[]): string {
  for (const candidate of localeCandidates(sources)) {
    const match = matchLocale(candidate, supported)
    if (match) return match
  }
  return SOURCE_LOCALE
}
