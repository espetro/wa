import assert from "node:assert/strict"
import { test } from "node:test"
import { DraftDenied, DraftStore, type DraftEvent } from "../src/drafts.ts"
import { type Message, type RawProfile, canRead, makeAliaser, projectMessage, resolveProfile } from "../src/profile.ts"

const raw: Record<string, RawProfile> = {
  reader: { read: { chats: ["family-*", "work-team"], window: "30d", fields: ["text", "time", "sender"] } },
  drafter: { extends: "reader", draft: { chats: ["family-*"] } },
  nobody: {},
}
const fam = { id: "1@g.us", name: "family-ppas" }
const boss = { id: "2@s.whatsapp.net", name: "boss" }
const NOW = 1_800_000_000
const alias = makeAliaser("install-secret")
const msg = (over: Partial<Message> = {}): Message => ({
  id: "m1", chat: fam, sender: "15550000001@s.whatsapp.net", text: "hi", time: NOW - 60, ...over,
})

test("deny by default", () => {
  const p = resolveProfile(raw, "nobody")
  assert.equal(canRead(p, fam), false)
  assert.equal(projectMessage(p, msg(), alias, NOW), null)
})

test("read scope globs match name or id, case-insensitive", () => {
  const p = resolveProfile(raw, "reader")
  assert.equal(canRead(p, fam), true)
  assert.equal(canRead(p, { id: "x", name: "FAMILY-x" }), true)
  assert.equal(canRead(p, boss), false)
})

test("window and field filtering, senders aliased not raw", () => {
  const p = resolveProfile(raw, "reader")
  assert.equal(projectMessage(p, msg({ time: NOW - 31 * 86400 }), alias, NOW), null)
  const out = projectMessage(p, msg(), alias, NOW)!
  assert.equal(out.text, "hi")
  assert.match(out.sender!, /^p_[0-9a-f]{8}$/)
  assert.ok(!JSON.stringify(out).includes("15550000001"))
  assert.equal(alias("a"), alias("a"))
  assert.notEqual(alias("a"), alias("b"))
})

test("extends merges and cycles are rejected", () => {
  const p = resolveProfile(raw, "drafter")
  assert.deepEqual(p.readChats, ["family-*", "work-team"])
  assert.deepEqual(p.draftChats, ["family-*"])
  assert.throws(() => resolveProfile({ a: { extends: "b" }, b: { extends: "a" } }, "a"), /cycle/)
})

test("agents cannot draft outside scope", () => {
  const ds = new DraftStore()
  assert.throws(() => ds.put(resolveProfile(raw, "reader"), fam, "claude", "yo"), DraftDenied)
  assert.throws(() => ds.put(resolveProfile(raw, "drafter"), boss, "claude", "yo"), DraftDenied)
})

test("draft lifecycle: put replaces, approve with edit, events fire", () => {
  const events: DraftEvent[] = []
  let t = 1000
  const ds = new DraftStore({ now: () => t, emit: (e) => events.push(e) })
  const p = resolveProfile(raw, "drafter")
  const a = ds.put(p, fam, "claude", "see you monday")
  const b = ds.put(p, fam, "claude", "see you monday at 8")
  assert.equal(b.id, a.id)
  assert.equal(b.revision, 2)
  assert.equal(ds.pending().length, 1)
  const { text } = ds.approve(b.id, "see you monday at 8pm")
  assert.equal(text, "see you monday at 8pm")
  assert.equal(ds.pending().length, 0)
  const approved = events.find((e) => e.type === "draft.approved")
  assert.ok(approved && approved.type === "draft.approved" && approved.edited)
  assert.throws(() => ds.approve(b.id), DraftDenied)
})

test("incoming message makes draft stale; ttl expires", () => {
  let t = 1000
  const ds = new DraftStore({ now: () => t, ttlSeconds: 100 })
  const p = resolveProfile(raw, "drafter")
  const d = ds.put(p, fam, "claude", "x")
  ds.onIncoming(fam.id)
  assert.equal(ds.pending().length, 0)
  assert.throws(() => ds.approve(d.id), DraftDenied)
  const d2 = ds.put(p, fam, "claude", "y")
  t += 101
  ds.sweep()
  assert.equal(ds.pending().length, 0)
  assert.throws(() => ds.approve(d2.id), /expired/)
})

test("DraftStore.all includes non-pending drafts", () => {
  const profiles = { ...raw }
  const store = new DraftStore()
  const d = store.put(resolveProfile(profiles, "drafter"), fam, "agent", "hi")
  store.discard(d.id)
  assert.equal(store.pending().length, 0)
  assert.equal(store.all().length, 1)
})
