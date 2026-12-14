// The i18n layer: locale resolution order, English fallback, ICU formatting, catalog shape,
// and Spanish chrome in the real TUI with message content left untouched.

import assert from "node:assert/strict"
import { test } from "node:test"
import { createTestApp, type Frame } from "tui"
import { SUPPORTED_LOCALES, catalogFor, createI18n, normalizeLocale, resolveLocale } from "../../src/tui/i18n/index.ts"
import { createTui } from "../../src/tui/main.ts"
import { TUI_TOKEN, startFakeHubExt } from "./fake-hub-ext.ts"

test("locale resolution: explicit, WA_LANG, WA_LOCALE, locale env, navigator, then en", () => {
  const sup = ["en", "es"]
  assert.equal(resolveLocale({ explicit: "es", env: { WA_LANG: "en" } }, sup), "es")
  assert.equal(resolveLocale({ env: { WA_LANG: "es", WA_LOCALE: "en", LANG: "en_US.UTF-8" } }, sup), "es")
  assert.equal(resolveLocale({ env: { WA_LOCALE: "es_MX.UTF-8", LANG: "en_US.UTF-8" } }, sup), "es")
  assert.equal(resolveLocale({ env: { LC_ALL: "es_ES.UTF-8", LANG: "en_US" } }, sup), "es")
  assert.equal(resolveLocale({ env: { LANG: "es_ES.UTF-8" }, navigatorLanguage: "en-US" }, sup), "es")
  assert.equal(resolveLocale({ env: {}, navigatorLanguage: "es-AR" }, sup), "es")
  assert.equal(resolveLocale({ env: {} }, sup), "en")
  assert.equal(resolveLocale({ env: { LANG: "C" }, navigatorLanguage: undefined }, sup), "en")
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
})

test("ICU plurals and placeholders format, and missing keys fall back to English or the key", () => {
  const en = createI18n({ locale: "en", env: {} })
  const es = createI18n({ locale: "es", env: {} })
  assert.equal(en.t("status.chats", { count: 1 }), "1 chat")
  assert.equal(en.t("status.chats", { count: 3 }), "3 chats")
  assert.equal(es.t("composer.queued", { seconds: 4 }), "en cola, se envía en 4s")
  assert.equal(es.t("composer.failed", { error: "boom {x}" }), "falló: boom {x}", "data is inserted verbatim")
  assert.equal(es.t("not.a.key"), "not.a.key")
  assert.equal(createI18n({ locale: "fr", env: {} }).locale, "en")
})

test("every Spanish key exists in English with the same placeholders and nothing is extra", () => {
  assert.deepEqual([...SUPPORTED_LOCALES].sort(), ["en", "es"])
  const en = catalogFor("en")
  const es = catalogFor("es")
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort())
  const names = (message: string) => [...message.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort().join(",")
  for (const key of Object.keys(en)) assert.equal(names(es[key] ?? ""), names(en[key] ?? ""), key)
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
    assert.ok(text.includes("conectado"), "status")
    assert.ok(/\d+ chats/.test(text), "plural count")
    assert.ok(text.includes("abrir") && text.includes("ayuda"), "footer hints")
    assert.ok(text.includes("family-ppas"), "chat names are data")
    app.press("?")
    app.settle()
    const help = app.screen().join("\n")
    assert.ok(help.includes("teclas de wa"), "dialog title")
    assert.ok(help.includes("marcar como leído"), "action descriptions")
  } finally {
    controller.stop()
    await hub.close()
  }
})
