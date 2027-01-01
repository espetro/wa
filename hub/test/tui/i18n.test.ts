// The i18n layer: locale resolution order, English fallback, ICU formatting, catalog shape,
// and Spanish chrome in the real TUI with message content left untouched.

import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { test } from "node:test"
import { createTestApp, type Frame } from "tui"
import {
  SUPPORTED_LOCALES,
  catalogFor,
  createI18n,
  fallbackChain,
  matchLocale,
  normalizeLocale,
  resolveLocale,
} from "../../src/tui/i18n/index.ts"
import { ACTIONS } from "../../src/tui/keymap.ts"
import { createTui } from "../../src/tui/main.ts"
import { fmtDay } from "../../src/tui/model.ts"
import { formatIcu, pluralCategory } from "../../src/tui/i18n/icu.ts"
import { IntlMessageFormat } from "intl-messageformat"
import { TUI_TOKEN, startFakeHubExt } from "./fake-hub-ext.ts"

test("locale resolution: explicit, WA_LANG, WA_LOCALE, locale env, then en", () => {
  const sup = ["en", "es"]
  assert.equal(resolveLocale({ explicit: "es", env: { WA_LANG: "en" } }, sup), "es")
  assert.equal(resolveLocale({ env: { WA_LANG: "es", WA_LOCALE: "en", LANG: "en_US.UTF-8" } }, sup), "es")
  assert.equal(resolveLocale({ env: { WA_LOCALE: "es_MX.UTF-8", LANG: "en_US.UTF-8" } }, sup), "es")
  assert.equal(resolveLocale({ env: { LC_ALL: "es_ES.UTF-8", LANG: "en_US" } }, sup), "es")
  assert.equal(resolveLocale({ env: {} }, sup), "en")
  assert.equal(resolveLocale({ env: { LANG: "C" } }, sup), "en")
  // An unsupported language does not stop the search: the next source can still match.
  assert.equal(resolveLocale({ explicit: "fr", env: { LANG: "es_ES" } }, sup), "es")
  assert.equal(resolveLocale({ explicit: "fr", env: { LANG: "de_DE" } }, sup), "en")
})

test("locale names are normalized", () => {
  assert.equal(normalizeLocale("es_MX.UTF-8"), "es-MX")
  assert.equal(normalizeLocale("ES"), "es")
  assert.equal(normalizeLocale("POSIX"), null)
  assert.equal(normalizeLocale(""), null)
  assert.equal(normalizeLocale("!!"), null)
  assert.equal(normalizeLocale("pt_br"), "pt-BR")
  assert.equal(normalizeLocale("ZH-hans-cn"), "zh-Hans-CN")
  assert.equal(normalizeLocale("zh_CN.GB2312"), "zh-CN")
  assert.equal(normalizeLocale("hi-in@x"), "hi-IN")
  assert.equal(normalizeLocale("es-419"), "es-419")
  assert.equal(normalizeLocale("de-DE-u-co-phonebk"), "de-DE")
  assert.equal(normalizeLocale("C.UTF-8"), null)
})

const ALL = ["en", "es", "de", "fr", "pt-BR", "hi", "zh-CN"]

test("negotiation: exact match first, case-insensitive, underscores or hyphens", () => {
  for (const [requested, want] of [
    ["pt-BR", "pt-BR"],
    ["pt-br", "pt-BR"],
    ["PT_BR", "pt-BR"],
    ["pt_BR.UTF-8", "pt-BR"],
    ["zh-cn", "zh-CN"],
    ["ZH_cn", "zh-CN"],
    ["de", "de"],
    ["FR", "fr"],
  ] as const) {
    assert.equal(matchLocale(requested, ALL), want, requested)
  }
})

test("negotiation: regional tags fall back to their language", () => {
  assert.equal(matchLocale("hi-IN", ALL), "hi")
  assert.equal(matchLocale("de-AT", ALL), "de")
  assert.equal(matchLocale("de-CH", ALL), "de")
  assert.equal(matchLocale("fr-CA", ALL), "fr")
  assert.equal(matchLocale("es-419", ALL), "es")
  assert.equal(matchLocale("es-MX", ALL), "es")
  assert.equal(matchLocale("en-GB", ALL), "en")
})

test("negotiation: pt and zh with only pt-BR and zh-CN catalogs", () => {
  // A bare language, or a sibling region, takes the one catalog of that language.
  assert.equal(matchLocale("pt", ALL), "pt-BR")
  assert.equal(matchLocale("pt-PT", ALL), "pt-BR")
  assert.equal(matchLocale("zh", ALL), "zh-CN")
  assert.equal(matchLocale("zh-Hans", ALL), "zh-CN")
  assert.equal(matchLocale("zh-Hans-CN", ALL), "zh-CN")
  assert.equal(matchLocale("zh-SG", ALL), "zh-CN")
  // Traditional Chinese has no catalog: Simplified is the last resort before English.
  assert.equal(matchLocale("zh-TW", ALL), "zh-CN")
  assert.equal(matchLocale("zh-Hant", ALL), "zh-CN")
  assert.equal(matchLocale("zh-HK", ALL), "zh-CN")
})

test("negotiation: a pt catalog beats pt-BR for pt-PT, and the same script wins among siblings", () => {
  assert.equal(matchLocale("pt-PT", ["en", "pt", "pt-BR"]), "pt")
  assert.equal(matchLocale("pt-BR", ["en", "pt", "pt-BR"]), "pt-BR")
  assert.equal(matchLocale("zh-TW", ["en", "zh-CN", "zh-TW"]), "zh-TW")
  assert.equal(matchLocale("zh-HK", ["en", "zh-CN", "zh-TW"]), "zh-TW", "same script sibling")
  assert.equal(matchLocale("zh", ["en", "zh-TW", "zh-CN"]), "zh-CN", "bare zh is Simplified")
})

test("negotiation: unsupported languages and junk match nothing", () => {
  assert.equal(matchLocale("ja", ALL), null)
  assert.equal(matchLocale("ja-JP", ALL), null)
  assert.equal(matchLocale("C", ALL), null)
  assert.equal(matchLocale("!!", ALL), null)
})

test("the lookup chain is most specific first and ends at the language", () => {
  assert.deepEqual(fallbackChain("pt-BR"), ["pt-BR", "pt"])
  assert.deepEqual(fallbackChain("hi_IN"), ["hi-IN", "hi"])
  assert.deepEqual(fallbackChain("zh-TW"), ["zh-Hant-TW", "zh-TW", "zh-Hant", "zh"])
  assert.deepEqual(fallbackChain("zh-CN"), ["zh-Hans-CN", "zh-CN", "zh-Hans", "zh"])
  assert.deepEqual(fallbackChain("de"), ["de"])
  assert.deepEqual(fallbackChain("nope!"), [])
})

test("resolveLocale walks the sources with the full chain, then falls back to en", () => {
  assert.equal(resolveLocale({ env: { LANG: "pt_BR.UTF-8" } }, ALL), "pt-BR")
  assert.equal(resolveLocale({ env: { LANG: "zh_CN.UTF-8" } }, ALL), "zh-CN")
  assert.equal(resolveLocale({ env: { LANG: "zh_TW.UTF-8" } }, ALL), "zh-CN")
  assert.equal(resolveLocale({ env: { LC_ALL: "hi_IN.UTF-8", LANG: "en_US" } }, ALL), "hi")
  assert.equal(resolveLocale({ explicit: "ja", env: { WA_LANG: "de-AT", LANG: "fr_FR" } }, ALL), "de")
  assert.equal(resolveLocale({ explicit: "ja", env: { LANG: "ko_KR.UTF-8" } }, ALL), "en")
  assert.equal(resolveLocale({ env: {} }, ALL), "en")
})

test("ICU plurals and placeholders format, and missing keys fall back to English or the key", () => {
  const en = createI18n({ locale: "en", env: {} })
  const es = createI18n({ locale: "es", env: {} })
  assert.equal(en.t("status.chats", { count: 1 }), "1 chat")
  assert.equal(en.t("status.chats", { count: 3 }), "3 chats")
  assert.equal(es.t("composer.queued", { seconds: 4 }), "en cola, se envía en 4s")
  assert.equal(es.t("composer.failed", { error: "boom {x}" }), "falló: boom {x}", "data is inserted verbatim")
  assert.equal(es.t("not.a.key"), "not.a.key")
  assert.equal(createI18n({ locale: "ja", env: {} }).locale, "en")
})

test("every catalog has exactly the English keys with the same placeholders", () => {
  assert.deepEqual([...SUPPORTED_LOCALES].sort(), [...ALL].sort())
  const en = catalogFor("en")
  const names = (message: string) => [...message.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort().join(",")
  for (const locale of ALL.filter((l) => l !== "en")) {
    const catalog = catalogFor(locale)
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(en).sort(), locale)
    for (const key of Object.keys(en)) assert.equal(names(catalog[key] ?? ""), names(en[key] ?? ""), `${locale} ${key}`)
  }
})

test("every catalog message formats for sample values without throwing or leaking ICU syntax", () => {
  const values = { count: 2, agent: "bot", error: "e", seconds: 3, phone: "+1", id: "m1", percent: 40, attempt: 2, when: "Today 14:03", account: "a", path: "/p", chat: "Test Chat", preview: "hello", deleted: 1, failed: 1 }
  for (const locale of ALL) {
    const { t } = createI18n({ locale, env: {} })
    for (const key of Object.keys(catalogFor("en"))) {
      const out = t(key, values)
      assert.notEqual(out, key, `${locale} ${key} fell back to its key`)
      assert.ok(!/[{}]|plural/.test(out), `${locale} ${key}: ${out}`)
    }
  }
})

test("plurals follow each language's CLDR rules", () => {
  const count = (locale: string, key: string, n: number) => createI18n({ locale, env: {} }).t(key, { count: n })
  const chats = "status.chats"
  assert.equal(count("en", chats, 1), "1 chat")
  assert.equal(count("de", chats, 1), "1 Chat")
  assert.equal(count("de", chats, 2), "2 Chats")
  assert.equal(count("es", chats, 1), "1 chat")
  assert.equal(count("es", chats, 0), "0 chats")
  // French and Portuguese: "one" covers 0 and 1.
  assert.equal(count("fr", chats, 0), "0 discussion")
  assert.equal(count("fr", chats, 1), "1 discussion")
  assert.equal(count("fr", chats, 2), "2 discussions")
  assert.equal(count("pt-BR", chats, 0), "0 conversa")
  assert.equal(count("pt-BR", chats, 1), "1 conversa")
  assert.equal(count("pt-BR", chats, 5), "5 conversas")
  // Hindi: 0 and 1 are "one"; the noun does not inflect, the participle does.
  assert.equal(count("hi", chats, 0), "0 चैट")
  assert.equal(count("hi", chats, 1), "1 चैट")
  assert.equal(count("hi", "notice.copied", 1), "1 मैसेज कॉपी किया गया")
  assert.equal(count("hi", "notice.copied", 2), "2 मैसेज कॉपी किए गए")
  // Chinese has only "other": a count never changes the sentence shape.
  assert.equal(count("zh-CN", chats, 1), "1 个聊天")
  assert.equal(count("zh-CN", chats, 7), "7 个聊天")
  assert.equal(count("zh-CN", "notice.copied", 1), "已复制 1 条消息")
  assert.equal(count("de", "notice.copied", 1), "1 Nachricht kopiert")
  assert.equal(count("fr", "notice.copied", 3), "3 messages copiés")
  assert.equal(count("pt-BR", "notice.copied", 1), "1 mensagem copiada")
})

test("plural audit: counted nouns pluralize; bare numbers and unit abbreviations stay plain", () => {
  const en = catalogFor("en")
  const counted = Object.entries(en).filter(([, message]) => /\{(count|seconds)\b/.test(message))
  assert.deepEqual(counted.map(([key]) => key).sort(), [
    "composer.queued",
    "dialog.deleteQuestionMany",
    "health.line.historyChunks",
    "health.line.keepalive",
    "health.line.offlinePending",
    "health.line.reconnectNext",
    "hint.copySelected",
    "hint.deleteSelected",
    "notice.copied",
    "notice.deletedForEveryone",
    "notice.deletedForMe",
    "status.chats",
  ])
  const plural = new Set(["dialog.deleteQuestionMany", "notice.copied", "notice.deletedForEveryone", "notice.deletedForMe", "status.chats", "health.line.historyChunks", "health.line.keepalive", "health.line.offlinePending"])
  for (const [key, message] of counted) {
    assert.equal(message.includes(", plural,"), plural.has(key), key)
  }
})

test("missing Spanish keys render the English message", () => {
  const es = createI18n({ locale: "es", env: {} })
  const catalog = catalogFor("es")
  const saved = catalog["list.empty"]
  delete catalog["list.empty"]
  try {
    assert.equal(es.t("list.empty"), "no chats")
  } finally {
    catalog["list.empty"] = saved ?? ""
  }
})

test("the TUI speaks Spanish in its chrome and never translates chat data", async () => {
  const hub = await startFakeHubExt({})
  const controller = createTui({ locale: "es", socket: hub.path, token: TUI_TOKEN })
  try {
    const app = createTestApp({
      columns: 120,
      rows: 24,
      surfaces: false,
      view: (frame: Frame) => controller.view(frame),
      keys: (key) => controller.keys(key, () => {}),
    })
    await controller.start()
    app.settle()
    const text = app.screen().join("\n")
    assert.ok(text.includes("listo"), "status")
    assert.ok(/\d+ chats/.test(text), "plural count")
    assert.ok(text.includes("abrir") && text.includes("comandos"), "footer hints")
    assert.ok(text.includes("family-ppas"), "chat names are data")
    app.press("ctrl+k")
    app.settle()
    assert.ok(app.screen().join("\n").includes("Centro de comandos"), "command center title")
    app.type("read")
    app.settle()
    const help = app.screen().join("\n")
    assert.ok(help.includes("Marcar como leído"), "command labels")
  } finally {
    controller.stop()
    await hub.close()
  }
})

test("layer boundary: presentational code only references keys, locale logic stays in i18n/", () => {
  const dir = new URL("../../src/tui/", import.meta.url)
  const files = readdirSync(dir).filter((name) => name.endsWith(".ts"))
  assert.ok(files.includes("view.ts") && files.includes("main.ts"))
  for (const name of files) {
    const text = readFileSync(new URL(name, dir), "utf8")
    assert.ok(!/locales\/.*\.json/.test(text), `${name} imports a catalog directly`)
    assert.ok(!/\blocale\s*[!=]==?\s*"/.test(text), `${name} branches on a locale`)
    assert.ok(!/Intl\.(DateTimeFormat|NumberFormat|PluralRules)/.test(text), `${name} formats with Intl outside i18n/`)
    assert.ok(!/\.startsWith\("(en|es|de|fr|pt|hi|zh)/.test(text), `${name} inspects a language prefix`)
  }
})

test("every keymap action has a catalog key whose English text is the action description", () => {
  const en = catalogFor("en")
  for (const [id, spec] of Object.entries(ACTIONS)) assert.equal(en[`action.${id}`], spec.description, id)
  for (const locale of ALL) for (const id of Object.keys(ACTIONS)) assert.ok(catalogFor(locale)[`action.${id}`], `${locale} ${id}`)
})

test("older days are formatted by the i18n layer per locale; English keeps its fixed form", () => {
  const stamp = Date.UTC(2026, 2, 3, 12) / 1000
  const now = Date.UTC(2026, 11, 14, 12) / 1000
  const day = (locale: string) => {
    const i18n = createI18n({ locale, env: {} })
    return fmtDay(stamp, now, { today: i18n.t("transcript.today"), yesterday: i18n.t("transcript.yesterday"), date: i18n.date })
  }
  assert.equal(day("en"), "3 Mar 2026")
  assert.ok(day("zh-CN").includes("2026年3月3日"), day("zh-CN"))
  assert.ok(/3.*2026/.test(day("de")) && day("de").includes("Mär"), day("de"))
  assert.ok(day("hi").includes("2026"), day("hi"))
  assert.equal(fmtDay(now, now, { today: "Hoje", yesterday: "Ontem" }), "Hoje")
})

test("table-driven date formatter matches CLDR short-month forms for every shipped locale", () => {
  for (const locale of ALL) {
    const i18n = createI18n({ locale, env: {} })
    for (let month = 0; month < 12; month++) {
      const date = new Date(Date.UTC(2026, month, 3, 12))
      if (locale === "en") {
        assert.equal(i18n.date(date), "3 Mar 2026".replace("Mar", ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month]))
      } else {
        assert.equal(i18n.date(date), new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }).format(date), `${locale} month ${month + 1}`)
      }
    }
  }
})

test("the native ICU subset formatter matches intl-messageformat on every catalog entry", () => {
  const counts = [0, 1, 2, 3, 5, 11, 20, 21, 100, 1_000_000]
  const values = {
    count: 2,
    agent: "bot",
    error: "e",
    seconds: 3,
    phone: "+1",
    id: "m1",
    account: "Test Phone",
    attempt: 3,
    path: "/tmp/wa.log",
    percent: 40,
    when: "2026-03-03 12:00",
    name: "Test Chat",
    chat: "Test Chat",
    preview: "hello",
    deleted: 1,
    failed: 1,
  }
  for (const locale of ALL) {
    const catalog = catalogFor(locale)
    for (const [key, message] of Object.entries(catalog)) {
      for (const n of counts) {
        const v = { ...values, count: n }
        assert.equal(
          formatIcu(message, locale, v),
          new IntlMessageFormat(message, locale).format(v) as string,
          `${locale} ${key} count=${n}`,
        )
      }
    }
  }
})

test("plural categories follow CLDR for the shipped locales", () => {
  assert.equal(pluralCategory("en", 1), "one")
  assert.equal(pluralCategory("en", 0), "other")
  assert.equal(pluralCategory("de", 1), "one")
  assert.equal(pluralCategory("fr", 0), "one")
  assert.equal(pluralCategory("fr", 1), "one")
  assert.equal(pluralCategory("fr", 2), "other")
  assert.equal(pluralCategory("pt-BR", 0), "one")
  assert.equal(pluralCategory("hi", 0), "one")
  assert.equal(pluralCategory("hi", 2), "other")
  assert.equal(pluralCategory("zh-CN", 1), "other")
  assert.equal(pluralCategory("zh-CN", 7), "other")
})
