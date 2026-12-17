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

test("draft key order is canonical across creates and reversed optional updates", () => {
  let t = 100
  const ds = new DraftStore({ now: () => t })
  const p = resolveProfile(raw, "drafter")
  const baseKeys = ["id", "chat", "agent", "text", "state", "revision", "createdAt", "updatedAt", "history"]
  const fullKeys = ["id", "chat", "agent", "text", "replyTo", "note", "state", "revision", "createdAt", "updatedAt", "history"]

  const first = ds.put(p, fam, "claude", "first")
  assert.deepEqual(Object.keys(first), baseKeys)
  assert.equal("replyTo" in first, false)
  assert.equal("note" in first, false)

  t = 200
  const updated = ds.put(p, fam, "claude", "second", { note: "check", replyTo: "m0" })
  assert.deepEqual(Object.keys(updated), fullKeys)
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(updated))), fullKeys)
  assert.equal(updated.revision, 2)
  assert.equal(updated.createdAt, 100)
  assert.equal(updated.updatedAt, 200)
  assert.deepEqual(updated.history, [{ text: "first", at: 100 }])

  t = 300
  const reordered = ds.put(p, fam, "claude", "third", { replyTo: "m1", note: "again" })
  assert.deepEqual(Object.keys(reordered), fullKeys)
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(reordered))), fullKeys)
  assert.equal(reordered.replyTo, "m1")
  assert.equal(reordered.note, "again")

  const kept = ds.put(p, fam, "claude", "fourth")
  assert.deepEqual(Object.keys(kept), fullKeys)
  assert.equal(kept.replyTo, "m1")
  assert.equal(kept.note, "again")
})

test("projectMessage key order follows AgentMessage declaration order regardless of readFields order", () => {
  const all = resolveProfile({ all: { read: { chats: ["family-*"], fields: ["time", "sender", "media", "text"] } } }, "all")
  const full = projectMessage(all, msg({ hasMedia: true }), alias, NOW)!
  const fullKeys = ["id", "text", "time", "sender", "media"]
  assert.deepEqual(Object.keys(full), fullKeys)
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(full))), fullKeys)

  const timeOnly = resolveProfile({ t: { read: { chats: ["family-*"], fields: ["time"] } } }, "t")
  const projectedTime = projectMessage(timeOnly, msg(), alias, NOW)!
  assert.deepEqual(Object.keys(projectedTime), ["id", "time"])
  assert.equal("text" in projectedTime, false)
  assert.equal("sender" in projectedTime, false)

  const textMedia = resolveProfile({ tm: { read: { chats: ["family-*"], fields: ["media", "text"] } } }, "tm")
  const projectedTextMedia = projectMessage(textMedia, msg({ hasMedia: false }), alias, NOW)!
  assert.deepEqual(Object.keys(projectedTextMedia), ["id", "text", "media"])
  assert.deepEqual(JSON.parse(JSON.stringify(projectedTextMedia)), { id: "m1", text: "hi", media: false })
})
