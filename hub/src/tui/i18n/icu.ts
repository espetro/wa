// Minimal ICU MessageFormat formatter for the TUI catalogs.
//
// Why this exists: `intl-messageformat` cannot compile statically under
// scriptc (it touches `Intl.*` constructors as values and `new Intl.Locale`),
// so scriptc moves it into a Node island that needs a ~97 MB libnode dylib
// beside the executable. The wa catalogs only use `{name}` placeholders,
// `{name, plural, ...}` (with `#`), and `{name, select, ...}`. Compiling that
// subset here keeps `wa` a single native binary with no runtime dylibs.
//
// `test/tui/i18n.test.ts` checks this formatter against `intl-messageformat`
// across every catalog entry and locale.

export interface PluralCase {
  exact?: number
  category?: string
  body: string
}

export interface PluralNode {
  kind: "plural" | "select"
  name: string
  cases: PluralCase[]
}

export interface VarNode {
  kind: "var"
  name: string
}

export type Segment = string | PluralNode | VarNode

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9"
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r"
}

/** Splits a message into literal text and top-level `{...}` arguments. */
export function parseMessage(source: string): Segment[] {
  const out: Segment[] = []
  let i = 0
  let buf = ""
  while (i < source.length) {
    if (source[i] !== "{") {
      buf += source[i]
      i++
      continue
    }
    if (buf) {
      out.push(buf)
      buf = ""
    }
    const end = matchBrace(source, i)
    if (end < 0) {
      // Unbalanced brace: keep it literal, like intl-messageformat's lenient mode.
      buf += source[i]
      i++
      continue
    }
    out.push(parseArgument(source.slice(i + 1, end)))
    i = end + 1
  }
  if (buf) out.push(buf)
  return out
}

function matchBrace(s: string, open: number): number {
  let depth = 0
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++
    else if (s[i] === "}") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function parseArgument(inner: string): Segment {
  let i = 0
  while (i < inner.length && isSpace(inner[i])) i++
  let name = ""
  while (i < inner.length && !isSpace(inner[i]) && inner[i] !== ",") {
    name += inner[i]
    i++
  }
  while (i < inner.length && isSpace(inner[i])) i++
  if (i >= inner.length || inner[i] !== ",") return { kind: "var", name }
  i++
  while (i < inner.length && isSpace(inner[i])) i++
  let type = ""
  while (i < inner.length && !isSpace(inner[i]) && inner[i] !== ",") {
    type += inner[i]
    i++
  }
  if (type !== "plural" && type !== "select") {
    // Unsupported argument type (number/date/time): render the raw value.
    return { kind: "var", name }
  }
  while (i < inner.length && inner[i] !== ",") i++
  i++
  const cases: PluralCase[] = []
  while (i < inner.length) {
    while (i < inner.length && isSpace(inner[i])) i++
    if (i >= inner.length) break
    let selector = ""
    if (inner[i] === "=") {
      i++
      while (i < inner.length && isDigit(inner[i])) selector += inner[i++]
      cases.push({ exact: Number(selector), body: "" })
    } else {
      while (i < inner.length && !isSpace(inner[i]) && inner[i] !== "{") selector += inner[i++]
      cases.push({ category: selector, body: "" })
    }
    while (i < inner.length && isSpace(inner[i])) i++
    if (inner[i] !== "{") break
    const end = matchBrace(inner, i)
    if (end < 0) break
    cases[cases.length - 1].body = inner.slice(i + 1, end)
    i = end + 1
  }
  return { kind: type, name, cases }
}

/** CLDR cardinal plural category for the locales wa ships. */
export function pluralCategory(locale: string, n: number): string {
  const lang = locale.toLowerCase().split(/[-_]/)[0]
  const abs = Math.abs(n)
  switch (lang) {
    case "fr":
    case "pt":
    case "hi":
      return abs === 0 || abs === 1 ? "one" : "other"
    case "zh":
    case "ja":
    case "ko":
      return "other"
    case "ru":
    case "uk":
    case "pl": {
      const mod10 = abs % 10
      const mod100 = abs % 100
      if (mod10 === 1 && mod100 !== 11) return "one"
      if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "few"
      if (mod10 === 0 || mod10 >= 5 || (mod100 >= 11 && mod100 <= 14)) return "many"
      return "other"
    }
    case "ar": {
      const mod100 = abs % 100
      if (abs === 0) return "zero"
      if (abs === 1) return "one"
      if (abs === 2) return "two"
      if (mod100 >= 3 && mod100 <= 10) return "few"
      if (mod100 >= 11 && mod100 <= 99) return "many"
      return "other"
    }
    default:
      return abs === 1 ? "one" : "other"
  }
}

function renderSegments(segments: Segment[], values: Record<string, string | number>, locale: string, hash: string | null): string {
  let out = ""
  for (const seg of segments) {
    if (typeof seg === "string") {
      out += hash === null ? seg : seg.replace(/#/g, hash)
      continue
    }
    if (seg.kind === "var") {
      const raw = values[seg.name]
      out += raw === undefined || raw === null ? "" : String(raw)
      continue
    }
    const raw = values[seg.name]
    if (seg.kind === "select") {
      const key = raw === undefined || raw === null ? "other" : String(raw)
      const hit = seg.cases.find((c) => c.category === key) ?? seg.cases.find((c) => c.category === "other")
      if (hit) out += renderSegments(parseMessage(hit.body), values, locale, hash)
      continue
    }
    const n = typeof raw === "number" ? raw : Number(raw ?? 0)
    const num = Number.isFinite(n) ? n : 0
    const exact = seg.cases.find((c) => c.exact !== undefined && c.exact === num)
    const cat = pluralCategory(locale, num)
    const hit = exact ?? seg.cases.find((c) => c.category === cat) ?? seg.cases.find((c) => c.category === "other")
    if (hit) out += renderSegments(parseMessage(hit.body), values, locale, formatNumber(num, locale))
  }
  return out
}

/**
 * Groups thousands the way `Intl.NumberFormat(locale)` does for the shipped
 * locales. The native binary has no ICU, so the separators are table-driven
 * here; `test/tui/i18n.test.ts` checks every catalog message against
 * `intl-messageformat` (which uses the platform ICU) so a drift is caught.
 */
export function formatNumber(n: number, locale: string): string {
  const lang = locale.toLowerCase().split(/[-_]/)[0]
  const neg = n < 0 ? "-" : ""
  const digits = String(Math.abs(Math.trunc(n)))
  let grouped = ""
  if (lang === "hi") {
    // Indian numbering: the last three digits, then groups of two.
    if (digits.length > 3) {
      const head = digits.slice(0, digits.length - 3)
      const tail = digits.slice(digits.length - 3)
      const parts = [tail]
      for (let end = head.length; end > 0; end -= 2) {
        parts.unshift(head.slice(Math.max(0, end - 2), end))
      }
      grouped = parts.join(",")
    } else {
      grouped = digits
    }
  } else {
    const sep = lang === "de" || lang === "es" || lang === "pt" ? "." : lang === "fr" ? " " : ","
    for (let i = 0; i < digits.length; i++) {
      if (i > 0 && (digits.length - i) % 3 === 0) grouped += sep
      grouped += digits[i]
    }
  }
  return neg + grouped
}

/** Formats an ICU message using the supported subset. */
export function formatIcu(source: string, locale: string, values?: Record<string, string | number>): string {
  if (!source.includes("{")) return source
  return renderSegments(parseMessage(source), values ?? {}, locale, null)
}
