import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import {
  detectSessions,
  formatSummary,
  importApp,
  importColors,
  importKeys,
  importNchat,
  keySpecs,
  parseConf,
  parseKeySequence,
  sessionDbPath,
} from "../../src/importers/nchat.ts"

const FIXTURE = resolve(import.meta.dirname, "fixtures/nchat")
const MAIN = resolve(import.meta.dirname, "../../src/cli/main.ts")
const NOW = new Date("2026-12-12T10:00:00.000Z")

function tmpEnv(): { dir: string; env: Record<string, string | undefined> } {
  const dir = mkdtempSync(join(tmpdir(), "wa-import-test-"))
  return { dir, env: { XDG_CONFIG_HOME: join(dir, "xdg") } }
}

test("parseConf: key=value lines, comments, trimming", () => {
  const conf = parseConf("# comment\n\nfoo=bar\n spaced = value with spaces \nbadline\n=x\n")
  assert.equal(conf.get("foo"), "bar")
  assert.equal(conf.get("spaced"), "value with spaces")
  assert.equal(conf.size, 2)
})

test("keySpecs: KEY_* names map to tui-sdk specs", () => {
  assert.deepEqual(keySpecs("KEY_CTRLA").specs, ["ctrl+a"])
  assert.deepEqual(keySpecs("KEY_DOWN").specs, ["down"])
  assert.deepEqual(keySpecs("KEY_NPAGE").specs, ["pagedown"])
  assert.deepEqual(keySpecs("KEY_PPAGE").specs, ["pageup"])
  assert.deepEqual(keySpecs("KEY_BTAB").specs, ["shift+tab"])
  assert.deepEqual(keySpecs("KEY_RETURN").specs, ["enter"])
  assert.deepEqual(keySpecs("KEY_BACKSPACE").specs, ["backspace"])
  assert.deepEqual(keySpecs("KEY_ALT_BACKSPACE").specs, ["alt+backspace"])
  assert.deepEqual(keySpecs("KEY_DC").specs, ["delete"])
  assert.deepEqual(keySpecs("KEY_F5").specs, ["f5"])
  assert.deepEqual(keySpecs("KEY_CTRL[").specs, ["ctrl+["])
  assert.deepEqual(keySpecs("KEY_CTRL@").specs, ["ctrl+space"])
  assert.deepEqual(keySpecs("KEY_SLEFT").specs, ["shift+left"])
})

test("keySpecs: octal escape sequences", () => {
  assert.deepEqual(keySpecs("\\33\\141").specs, ["alt+a"]) // ESC a
  assert.deepEqual(keySpecs("\\33\\11").specs, ["alt+tab"]) // ESC TAB
  assert.deepEqual(keySpecs("\\33\\177").specs, ["alt+backspace"]) // ESC DEL
  assert.deepEqual(keySpecs("\\33").specs, ["escape"])
  assert.deepEqual(keySpecs("\\141").specs, ["a"]) // single backslash octal byte
  assert.deepEqual(keySpecs("\\133").specs, ["["])
})

test("keySpecs: CSI/SS3 modifier sequences and comma lists dedupe", () => {
  const bw = keySpecs("\\33\\133\\61\\73\\63\\104,\\33\\142,\\33\\133\\61\\73\\71\\104,\\33\\33\\133\\104,\\33\\33\\117\\104")
  assert.deepEqual(bw.specs, ["alt+left", "alt+b"])
  const kw = keySpecs("\\33\\133\\63\\73\\63\\176,\\33\\50,\\33\\33\\133\\63\\176")
  assert.deepEqual(kw.specs, ["alt+delete", "alt+("])
})

test("keySpecs: unmapped forms report reasons", () => {
  assert.equal(keySpecs("KEY_NONE").specs.length, 0)
  assert.match(keySpecs("KEY_NONE").failures[0].reason, /unbound/)
  assert.equal(keySpecs("KEY_F13").specs.length, 0)
  assert.match(keySpecs("KEY_F13").failures[0].reason, /F1-F12/)
  assert.equal(keySpecs("KEY_MOUSE").specs.length, 0)
  assert.equal(keySpecs("KEY_RESIZE").specs.length, 0)
  assert.equal(keySpecs("KEY_DL").specs.length, 0)
  assert.equal(keySpecs("0x1234").specs.length, 0)
  assert.match(keySpecs("0x1234").failures[0].reason, /hex/)
  assert.equal(keySpecs("+").specs.length, 0)
  assert.equal(keySpecs("not-a-key").specs.length, 0)
})

test("keySpecs: printable chars", () => {
  assert.deepEqual(keySpecs("x").specs, ["x"])
  assert.deepEqual(keySpecs("X").specs, ["shift+x"])
  assert.deepEqual(keySpecs(",").specs, [","])
})

test("parseKeySequence: raw bytes", () => {
  assert.deepEqual(parseKeySequence([0x1b, 0x1b, 0x5b, 0x44]), { spec: "alt+left" })
  assert.deepEqual(parseKeySequence([0x1b, 0x5b, 0x31, 0x3b, 0x33, 0x44]), { spec: "alt+left" })
  assert.equal(parseKeySequence([0x1b, 0x5b, 0x39, 0x39, 0x7e]).spec, undefined)
})

test("importKeys on fixture: every action name kept verbatim", () => {
  const conf = parseConf(readFileSync(join(FIXTURE, "key.conf"), "utf8"))
  const { keys, mapped, unmapped } = importKeys(conf)
  assert.equal(keys.up, "up")
  assert.equal(keys.begin_line, "ctrl+a")
  assert.equal(keys.archive_chat, "alt+a")
  assert.deepEqual(keys.backward_word, ["alt+left", "alt+b"])
  assert.equal(keys.esc_key, "escape")
  assert.equal(keys.single_octal, "a")
  assert.equal(keys.upper, "shift+x")
  assert.equal(mapped.length, conf.size - unmappedActions(unmapped).length)
  const byAction = new Map(unmapped.map((u) => [u.action, u.reason]))
  assert.match(byAction.get("toggle_top") ?? "", /unbound/)
  assert.match(byAction.get("mouse") ?? "", /terminal event/)
  assert.match(byAction.get("fn13") ?? "", /F1-F12/)
  assert.match(byAction.get("hex_key") ?? "", /hex/)
  assert.match(byAction.get("plus") ?? "", /'\+'/)
  assert.ok(!("toggle_top" in keys))
  assert.ok(!("plus" in keys))
})

function unmappedActions(unmapped: { action: string }[]): string[] {
  return [...new Set(unmapped.map((u) => u.action))]
}

test("importColors: names, indexes, attrs; hex/usercolor/bogus ignored", () => {
  const conf = parseConf(readFileSync(join(FIXTURE, "color.conf"), "utf8"))
  const { theme, mapped, ignored } = importColors(conf)
  assert.equal(theme.help_color_bg, 0)
  assert.equal(theme.help_color_fg, 7)
  assert.equal(theme.help_attr, "reverse")
  assert.equal(theme.history_name_attr, "bold")
  assert.equal(theme.history_name_sent_color_fg, 8) // gray
  assert.equal(theme.list_color_unread_fg, 11)
  assert.equal(theme.listborder_color_fg, 12) // bright_blue
  assert.equal(theme.history_text_sent_color_fg, 15)
  assert.equal(theme.dialog_shaded_color_fg, 8)
  assert.ok(!("default_color_fg" in theme)) // empty = terminal default
  const reasons = ignored.map((i) => `${i.param}:${i.reason}`).join("\n")
  assert.match(reasons, /history_text_quoted_color_fg.*user/)
  assert.match(reasons, /history_text_attachment_color_fg.*truecolor/)
  assert.match(reasons, /history_text_recv_color_fg.*unsupported/)
  assert.ok(mapped.length > 0)
})

test("importApp: honored subset typed, rest ignored with reasons", () => {
  const conf = parseConf(readFileSync(join(FIXTURE, "app.conf"), "utf8"))
  const { app, honored, ignored } = importApp(conf)
  assert.equal(app.attachment_prefetch, 2)
  assert.equal(app.downloads_dir, "/tmp/fake-wa-downloads")
  assert.equal(app.timestamp_iso, true)
  assert.equal(app.link_send_preview, false)
  assert.equal(honored.length, 4)
  const byParam = new Map(ignored.map((i) => [i.param, i.reason]))
  assert.match(byParam.get("proxy_host") ?? "", /proxy/)
  assert.match(byParam.get("cache_enabled") ?? "", /cache/)
  assert.match(byParam.get("use_qr_terminal") ?? "", /pairing/)
  assert.match(byParam.get("unknown_nchat_option") ?? "", /unknown/)
  assert.ok(!byParam.has("attachment_prefetch")) // honored, not ignored
})

test("detectSessions: WhatsApp adoptable, Telegram unsupported", () => {
  const r = detectSessions(FIXTURE)
  assert.equal(r.whatsapp.length, 1)
  assert.equal(r.whatsapp[0].profile, "WhatsAppMd_+15550001111")
  assert.equal(r.whatsapp[0].action, "adoptable")
  assert.equal(r.unsupported.length, 1)
  assert.equal(r.unsupported[0].protocol, "Telegram")
  assert.match(r.unsupported[0].reason, /not supported/)
})

test("sessionDbPath: WA_SESSION_DB override and XDG default", () => {
  assert.equal(sessionDbPath({ WA_SESSION_DB: "/tmp/x.db" }), "/tmp/x.db")
  assert.equal(sessionDbPath({ XDG_CONFIG_HOME: "/tmp/xdg" }), "/tmp/xdg/wa/session.db")
})

test("importNchat end-to-end: merge, backup, idempotent, no clobber", () => {
  const { dir, env } = tmpEnv()
  try {
    const out = join(env.XDG_CONFIG_HOME as string, "wa", "config.json")
    // pre-existing config with unrelated keys
    mkdirSync(join(env.XDG_CONFIG_HOME as string, "wa"), { recursive: true })
    writeFileSync(out, JSON.stringify({ profiles: { reader: {} }, keys: { custom_action: "f9", up: "old-up" }, theme: { mine: 1 } }))

    const r1 = importNchat({ from: FIXTURE, env, now: NOW })
    assert.equal(r1.wrote, true)
    assert.ok(r1.backup)
    assert.ok(existsSync(r1.backup))

    const cfg = JSON.parse(readFileSync(out, "utf8"))
    assert.deepEqual(cfg.profiles, { reader: {} }) // unrelated keys preserved
    assert.equal(cfg.keys.custom_action, "f9") // existing keys preserved
    assert.equal(cfg.keys.up, "up") // nchat wins on conflict
    assert.equal(cfg.theme.mine, 1)
    assert.equal(cfg.theme.help_color_bg, 0)
    assert.equal(cfg.app.timestamp_iso, true)
    assert.deepEqual(cfg.imported, { from: "nchat", at: NOW.toISOString() })

    // backup holds the pre-import config
    const bak = JSON.parse(readFileSync(r1.backup as string, "utf8"))
    assert.equal(bak.keys.up, "old-up")
    assert.equal(bak.imported, undefined)

    // second run: idempotent except imported.at
    const r2 = importNchat({ from: FIXTURE, env, now: new Date("2026-12-13T00:00:00.000Z") })
    const cfg2 = JSON.parse(readFileSync(out, "utf8"))
    delete cfg2.imported
    delete cfg.imported
    assert.deepEqual(cfg2, cfg)
    assert.equal(r2.backup !== undefined, true) // still backs up before rewrite
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("importNchat dry-run writes nothing", () => {
  const { dir, env } = tmpEnv()
  try {
    const out = join(env.XDG_CONFIG_HOME as string, "wa", "config.json")
    const r = importNchat({ from: FIXTURE, env, dryRun: true, now: NOW })
    assert.equal(r.wrote, false)
    assert.equal(r.backup, undefined)
    assert.equal(existsSync(out), false)
    assert.match(formatSummary(r), /dry run/)
    assert.match(formatSummary(r), /would write/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("importNchat refuses invalid existing config", () => {
  const { dir, env } = tmpEnv()
  try {
    const out = join(env.XDG_CONFIG_HOME as string, "wa", "config.json")
    mkdirSync(join(env.XDG_CONFIG_HOME as string, "wa"), { recursive: true })
    writeFileSync(out, "{not json")
    assert.throws(() => importNchat({ from: FIXTURE, env, now: NOW }), /not valid JSON/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("session adoption: dry-run describes, real copies 0600, refuses overwrite", () => {
  const { dir, env } = tmpEnv()
  try {
    env.WA_SESSION_DB = join(dir, "wa-session", "session.db")
    // dry run with --adopt-session: describes only
    const dry = importNchat({ from: FIXTURE, env, dryRun: true, adoptSession: true, now: NOW })
    assert.equal(existsSync(env.WA_SESSION_DB), false)
    assert.match(dry.session.whatsapp[0].action, /would adopt/)
    assert.match(formatSummary(dry), /would adopt/)

    // real run: copies the fake session.db with 0600
    const real = importNchat({ from: FIXTURE, env, adoptSession: true, now: NOW })
    assert.equal(real.session.adopted?.length, 1)
    assert.equal(real.session.adopted?.[0].profile, "WhatsAppMd_+15550001111")
    const mode = statSync(env.WA_SESSION_DB).mode & 0o777
    assert.equal(mode, 0o600)
    assert.equal(readFileSync(env.WA_SESSION_DB, "utf8"), readFileSync(join(FIXTURE, "profiles/WhatsAppMd_+15550001111/session.db"), "utf8"))
    assert.match(formatSummary(real), /WARNING: nchat and wa must NEVER run/)

    // second adoption refuses to overwrite
    const again = importNchat({ from: FIXTURE, env, adoptSession: true, now: NOW })
    assert.equal(again.session.refused?.length, 1)
    assert.match(again.session.refused?.[0].reason ?? "", /already exists/)
    assert.equal(again.session.whatsapp[0].action, "refused")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("session adoption: without --adopt-session only reports", () => {
  const { dir, env } = tmpEnv()
  try {
    env.WA_SESSION_DB = join(dir, "session.db")
    const r = importNchat({ from: FIXTURE, env, now: NOW })
    assert.equal(r.session.whatsapp[0].action, "adoptable")
    assert.equal(r.session.adopted, undefined)
    assert.equal(existsSync(env.WA_SESSION_DB), false)
    assert.match(formatSummary(r), /Telegram_\+15550002222: not supported yet/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("session adoption: multiple WhatsApp profiles adopt only the first", () => {
  const { dir, env } = tmpEnv()
  try {
    // build a fake nchat dir with two WhatsApp profiles
    const from = join(dir, "nchat")
    for (const p of ["WhatsAppMd_+10000000001", "WhatsAppMd_+10000000002"]) {
      mkdirSync(join(from, "profiles", p), { recursive: true })
      writeFileSync(join(from, "profiles", p, "session.db"), "fake")
    }
    writeFileSync(join(from, "key.conf"), "up=KEY_UP\n")
    env.WA_SESSION_DB = join(dir, "session.db")
    const r = importNchat({ from, env, adoptSession: true, now: NOW })
    assert.equal(r.session.adopted?.length, 1)
    assert.equal(r.session.adopted?.[0].profile, "WhatsAppMd_+10000000001")
    assert.match(r.session.whatsapp[1].action, /skipped/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("cli: wa import nchat --dry-run prints summary, writes nothing", async () => {
  const { dir, env } = tmpEnv()
  try {
    const out = join(env.XDG_CONFIG_HOME as string, "wa", "config.json")
    const child = spawn(process.execPath, [MAIN, "import", "nchat", "--from", FIXTURE, "--out", out, "--dry-run"], {
      env: { ...process.env, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")))
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")))
    const code = await new Promise<number>((res) => child.on("close", (c) => res(c ?? -1)))
    assert.equal(code, 0, stderr)
    // non-tty stdout defaults to JSON, same as the other wa commands
    const result = JSON.parse(stdout)
    assert.equal(result.dryRun, true)
    assert.equal(result.wrote, false)
    assert.equal(result.keys.mapped > 0, true)
    assert.equal(existsSync(out), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("cli: wa import nchat writes config", async () => {
  const { dir, env } = tmpEnv()
  try {
    const out = join(env.XDG_CONFIG_HOME as string, "wa", "config.json")
    const child = spawn(process.execPath, [MAIN, "import", "nchat", "--from", FIXTURE, "--out", out], {
      env: { ...process.env, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stderr = ""
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")))
    const code = await new Promise<number>((res) => child.on("close", (c) => res(c ?? -1)))
    assert.equal(code, 0, stderr)
    const cfg = JSON.parse(readFileSync(out, "utf8"))
    assert.equal(cfg.imported.from, "nchat")
    assert.equal(cfg.keys.up, "up")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
