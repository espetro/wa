// The TUI's i18n layer. View code asks for `t("key", values)`; it never holds user-facing
// chrome literals. Catalogs live in ./locales (en is the source, every other language is filled by intl-ai, see
// hub/intl-ai.toml). Messages are ICU MessageFormat, formatted by ./icu.ts.
//
// Only chrome is translated. WhatsApp message text, chat names and hub error text are data and
// are passed in as values, never looked up.

import { formatIcu } from "./icu.ts"
import en from "./locales/en.json" with { type: "json" }
import de from "./locales/de.json" with { type: "json" }
import es from "./locales/es.json" with { type: "json" }
import fr from "./locales/fr.json" with { type: "json" }
import hi from "./locales/hi.json" with { type: "json" }
import ptBR from "./locales/pt-BR.json" with { type: "json" }
import zhCN from "./locales/zh-CN.json" with { type: "json" }
import { SOURCE_LOCALE, resolveLocale, type LocaleSources } from "./locale.ts"

export { SOURCE_LOCALE, fallbackChain, localeCandidates, matchLocale, normalizeLocale, parseLocale, resolveLocale } from "./locale.ts"
export type { LocaleParts, LocaleSources } from "./locale.ts"

type Nested = { [key: string]: string | Nested }
export type Values = Record<string, string | number>
export type Translate = (key: MessageKey, values?: Values) => string

export type Catalog = Record<string, string>

/** Flattens the nested JSON intl-ai writes into dotted keys: { a: { b: "x" } } becomes "a.b". */
export function flatten(tree: Nested, prefix = "", out: Catalog = {}): Catalog {
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === "" ? key : `${prefix}.${key}`
    if (typeof value === "string") out[path] = value
    else flatten(value, path, out)
  }
  return out
}

const catalogs: Record<string, Catalog> = {
  en: flatten(en as Nested),
  es: flatten(es as Nested),
  de: flatten(de as Nested),
  fr: flatten(fr as Nested),
  "pt-BR": flatten(ptBR as Nested),
  hi: flatten(hi as Nested),
  "zh-CN": flatten(zhCN as Nested),
}

export type MessageKey = string
export const SUPPORTED_LOCALES: readonly string[] = Object.keys(catalogs)

/** The catalog for a locale, for tests and tooling. */
export function catalogFor(locale: string): Catalog {
  return catalogs[locale] ?? {}
}

function format(locale: string, source: string, values: Values | undefined): string {
  return formatIcu(source, locale, values)
}

export interface I18n {
  locale: string
  t: Translate
  /** A calendar day in the locale's own form ("3 Mar 2026", "3 mars 2026", "2026年3月3日"). */
  date: (date: Date) => string
}

export interface I18nOptions {
  /** An explicit locale, for example from a flag or a test. Wins over the environment. */
  locale?: string | undefined
  env?: Record<string, string | undefined>
}

/** The environment sources of this runtime: process.env. */
function runtimeSources(options: I18nOptions): LocaleSources {
  return {
    explicit: options.locale,
    env: options.env ?? (typeof process !== "undefined" ? process.env : {}),
  }
}

/**
 * Builds a translator. A missing key in the locale falls back to English, and a key missing
 * everywhere (or a message that fails to format) returns the key itself, so the screen never
 * crashes on a catalog problem.
 */
export function createI18n(options: I18nOptions = {}): I18n {
  const locale = resolveLocale(runtimeSources(options), SUPPORTED_LOCALES)
  const catalog = catalogs[locale] ?? {}
  const source = catalogs[SOURCE_LOCALE] ?? {}
  const t: Translate = (key, values) => {
    const message = catalog[key] ?? source[key]
    if (message === undefined) return key
    try {
      return format(catalog[key] === undefined ? SOURCE_LOCALE : locale, message, values)
    } catch {
      return key
    }
  }
  return { locale, t, date: dateFormatter(locale) }
}

const ENGLISH_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

// CLDR short months for the shipped locales. Table-driven so the native binary
// never touches `Intl` (scriptc's musl runtime pack has no ICU).
const SHORT_MONTHS: Record<string, readonly string[]> = {
  en: ENGLISH_MONTHS,
  es: ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sept", "oct", "nov", "dic"],
  de: ["Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sept.", "Okt.", "Nov.", "Dez."],
  fr: ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."],
  "pt-BR": ["jan.", "fev.", "mar.", "abr.", "mai.", "jun.", "jul.", "ago.", "set.", "out.", "nov.", "dez."],
  hi: ["जन॰", "फ़र॰", "मार्च", "अप्रैल", "मई", "जून", "जुल॰", "अग॰", "सित॰", "अक्टू॰", "नव॰", "दिस॰"],
  "zh-CN": ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"],
}

/** The day formatter for a locale. English keeps the fixed "3 Mar 2026" form; others use CLDR short months. */
function dateFormatter(locale: string): (date: Date) => string {
  if (locale === SOURCE_LOCALE) {
    return (date) => `${date.getDate()} ${ENGLISH_MONTHS[date.getMonth()]} ${date.getFullYear()}`
  }
  const months = SHORT_MONTHS[locale] ?? ENGLISH_MONTHS
  switch (locale) {
    case "zh-CN":
      return (date) => `${date.getFullYear()}年${months[date.getMonth()]}${date.getDate()}日`
    case "de":
      return (date) => `${date.getDate()}. ${months[date.getMonth()]} ${date.getFullYear()}`
    case "pt-BR":
      return (date) => `${date.getDate()} de ${months[date.getMonth()]} de ${date.getFullYear()}`
    default:
      return (date) => `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`
  }
}
