// Locale resolution: which language the TUI chrome speaks.
//
// Order: explicit option, then WA_LANG, then WA_LOCALE, then the usual locale environment
// variables (LC_ALL, LC_MESSAGES, LANG), then the browser's navigator.language (the web
// preview), then English. Only locales with a catalog are picked; "es-MX" resolves to "es".

export const SOURCE_LOCALE = "en"

/** Normalizes "es_MX.UTF-8", "ES-mx" and "es@euro" to "es-MX"; null for "C", "POSIX" and junk. */
export function normalizeLocale(raw: string | undefined | null): string | null {
  if (!raw) return null
  const base = raw.split(".")[0]?.split("@")[0]?.trim() ?? ""
  if (base === "" || base === "C" || base === "POSIX") return null
  const parts = base.replace(/_/g, "-").split("-")
  const language = parts[0]?.toLowerCase() ?? ""
  if (!/^[a-z]{2,3}$/.test(language)) return null
  const region = parts[1] && /^[A-Za-z]{2}$/.test(parts[1]) ? `-${parts[1].toUpperCase()}` : ""
  return `${language}${region}`
}

/** The best supported locale for a requested one: exact, then its language, else null. */
export function matchLocale(requested: string, supported: readonly string[]): string | null {
  if (supported.includes(requested)) return requested
  const language = requested.split("-")[0] ?? ""
  return supported.includes(language) ? language : null
}

export interface LocaleSources {
  explicit?: string | undefined
  env?: Record<string, string | undefined>
  navigatorLanguage?: string | undefined
}

/** The ordered candidates, before matching against the supported list. */
export function localeCandidates(sources: LocaleSources): string[] {
  const env = sources.env ?? {}
  const raw = [sources.explicit, env.WA_LANG, env.WA_LOCALE, env.LC_ALL, env.LC_MESSAGES, env.LANG, sources.navigatorLanguage]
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
