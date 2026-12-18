// The account commands, driven as a user drives them: a real CLI process, an
// isolated HOME and config dir, and the profiles file the commands write.
//
// The rule under test is the one that matters: only the human account sends,
// and the file the commands write is the file the hub reads.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"

import { makeIsoDir, runCliIn } from "./child-process.ts"
import { startFakeHub, TOKEN, type FakeHub } from "./fake-hub.ts"

/** One isolation for a whole sequence of commands. */
interface Iso {
  dir: string
  config: string
  state: string
  cleanup: () => void
}

function iso(): Iso {
  const dir = makeIsoDir("wa-account-cli-")
  return {
    dir,
    config: join(dir, "cfg"),
    state: join(dir, "state"),
    cleanup: () => {},
  }
}

/** The profiles file the commands wrote. */
function readProfilesFile(i: Iso): Record<string, unknown> {
  return JSON.parse(readFileSync(join(i.config, "wa", "profiles.json"), "utf8")) as Record<string, unknown>
}

test("wa account create writes a profile the hub can read", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "create", "assistant", "--read-chat", "Team*", "--draft-chat", "Team*", "--json"])
    assert.equal(res.code, 0, res.stderr)
    const row = JSON.parse(res.stdout.trim()) as Record<string, unknown>
    assert.equal(row.name, "assistant")
    assert.equal(row.role, "agent")
    assert.equal(row.maySend, false)
    assert.equal(row.hasToken, false)
    assert.deepEqual(readProfilesFile(i), {
      assistant: {
        read: { chats: ["Team*"] },
        draft: { chats: ["Team*"] },
      },
    })
  } finally {
    i.cleanup()
  }
})

test("the profiles file the commands write has the shape the hub reads", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "create", "assistant", "--read-chat", "Team*", "--read-window", "30d", "--json"])
    assert.equal(res.code, 0, res.stderr)
    const parsed = readProfilesFile(i) as Record<string, Record<string, unknown>>
    assert.deepEqual(parsed, {
      assistant: { read: { chats: ["Team*"], window: "30d" } },
    })
  } finally {
    i.cleanup()
  }
})

test("wa account list shows the role, the state and the token", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--read-chat", "Team*", "--json"])).code, 0)
    const list = await runCliIn(i.dir, ["account", "list", "--text"])
    assert.equal(list.code, 0, list.stderr)
    assert.match(list.stdout, /assistant\s+agent \(read and draft\)/)
    assert.match(list.stdout, /human\s+human \(may send\)/)
    assert.match(list.stdout, /no token/)
  } finally {
    i.cleanup()
  }
})

test("wa account list asks the hub when the hub will serve the list", async () => {
  const i = iso()
  const hub: FakeHub = await startFakeHub()
  try {
    const res = await runCliIn(i.dir, ["account", "list", "--json"], { WA_HUB_ADDR: hub.path, WA_TOKEN: TOKEN })
    assert.equal(res.code, 0, res.stderr)
    // The JSON output is one object per line, like every other list wa prints.
    const rows = res.stdout
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { name: string; role: string })
    const names = rows.map((r) => r.name)
    assert.ok(names.includes("human"), "the hub serves the human profile")
    assert.ok(names.includes("assistant"), "the hub serves the agent profile")
    assert.ok(hub.requests.some((r) => r.method === "profiles.list"), "the hub was asked")
  } finally {
    await hub.close()
    i.cleanup()
  }
})

test("wa account select sets the account clients act as", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    const selected = await runCliIn(i.dir, ["account", "select", "assistant", "--json"])
    assert.equal(selected.code, 0, selected.stderr)
    const row = JSON.parse(selected.stdout.trim()) as { account: string; previous: string }
    assert.equal(row.account, "assistant")
    assert.equal(row.previous, "human")
    assert.equal(readFileSync(join(i.config, "wa", "default-account"), "utf8").trim(), "assistant")
  } finally {
    i.cleanup()
  }
})

test("wa account select refuses an account that does not exist", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "select", "nobody"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /no such account/)
  } finally {
    i.cleanup()
  }
})

test("wa account update changes the capabilities and leaves the rest alone", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--read-chat", "Team*", "--json"])).code, 0)
    const res = await runCliIn(i.dir, ["account", "update", "assistant", "--read-window", "7d", "--json"])
    assert.equal(res.code, 0, res.stderr)
    const row = JSON.parse(res.stdout.trim()) as { name: string; updated: boolean }
    assert.equal(row.name, "assistant")
    assert.equal(row.updated, true)
    const parsed = readProfilesFile(i) as Record<string, Record<string, unknown>>
    assert.deepEqual(parsed, {
      assistant: { read: { chats: ["Team*"], window: "7d" } },
    })
  } finally {
    i.cleanup()
  }
})

test("an agent account may not send, and the command says so", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "create", "robot", "--may-send"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /may not send/)
    assert.match(res.stderr, /only the human account sends/)
    assert.equal(existsSync(join(i.config, "wa", "profiles.json")), false, "nothing was written")
  } finally {
    i.cleanup()
  }
})

test("the account commands reach the hub as the human, even when another account is selected", async () => {
  const i = iso()
  const hub = await startFakeHub()
  try {
    // The person at the keyboard has a token; the selected agent account has none.
    mkdirSync(join(i.state, "wa"), { recursive: true })
    writeFileSync(join(i.state, "wa", "human.token"), TOKEN)
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    assert.equal((await runCliIn(i.dir, ["account", "select", "assistant", "--json"])).code, 0)
    const res = await runCliIn(i.dir, ["account", "status", "--json"], { WA_HUB_ADDR: hub.path })
    assert.equal(res.code, 0, res.stderr)
    assert.ok(hub.requests.some((r) => r.method === "profiles.list"), "the hub was asked")
    assert.ok(hub.requests.some((r) => r.method === "health"), "the hub served the device state")
  } finally {
    await hub.close()
    i.cleanup()
  }
})

test("a session that acts as an agent account may not manage the accounts", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    const created = await runCliIn(i.dir, ["account", "create", "robot", "--profile", "assistant"])
    assert.notEqual(created.code, 0)
    assert.match(created.stderr, /may not manage the accounts/)
    const selected = await runCliIn(i.dir, ["account", "select", "human", "--profile", "assistant"])
    assert.notEqual(selected.code, 0)
    assert.match(selected.stderr, /may not manage the accounts/)
    const deleted = await runCliIn(i.dir, ["account", "delete", "assistant", "--profile", "assistant"])
    assert.notEqual(deleted.code, 0)
    assert.match(deleted.stderr, /may not manage the accounts/)
    assert.ok(readProfilesFile(i).assistant, "the profile is still there")
  } finally {
    i.cleanup()
  }
})

test("WA_PROFILE names the account the session acts as, and an agent account may not manage the accounts", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "create", "robot"], { WA_PROFILE: "assistant" })
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /may not manage the accounts/)
    assert.equal(existsSync(join(i.config, "wa", "profiles.json")), false, "nothing was written")
  } finally {
    i.cleanup()
  }
})

test("wa token create mints as the human, whatever account the token is for", async () => {
  const i = iso()
  const hub = await startFakeHub()
  try {
    // The person at the keyboard has a token; the account the token is for has none.
    mkdirSync(join(i.state, "wa"), { recursive: true })
    writeFileSync(join(i.state, "wa", "human.token"), TOKEN)
    const res = await runCliIn(i.dir, ["token", "create", "--profile", "assistant", "--json"], {
      WA_HUB_ADDR: hub.path,
    })
    assert.equal(res.code, 0, res.stderr)
    const row = JSON.parse(res.stdout.trim()) as { id: string; profile: string }
    assert.equal(row.profile, "assistant")
    assert.equal(row.id, "tok_1")
    assert.deepEqual(hub.requests.at(-1)?.params, { profile: "assistant" })
  } finally {
    await hub.close()
    i.cleanup()
  }
})

test("wa account delete refuses the account in use", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    assert.equal((await runCliIn(i.dir, ["account", "select", "assistant", "--json"])).code, 0)
    const res = await runCliIn(i.dir, ["account", "delete", "assistant"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /is in use/)
    assert.ok(readProfilesFile(i).assistant, "the profile is still there")
  } finally {
    i.cleanup()
  }
})

test("wa account delete removes the profile when it is not in use", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    assert.equal((await runCliIn(i.dir, ["account", "select", "assistant", "--json"])).code, 0)
    // The selected account is in use, so a session that acts as the human
    // cannot delete it either: the clients would be left pointing at nothing.
    const inUse = await runCliIn(i.dir, ["account", "delete", "assistant", "--profile", "human", "--text"])
    assert.notEqual(inUse.code, 0)
    assert.match(inUse.stderr, /is in use/)
    assert.equal((await runCliIn(i.dir, ["account", "select", "human", "--json"])).code, 0)
    const res = await runCliIn(i.dir, ["account", "delete", "assistant", "--text"])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /deleted the account assistant/)
    assert.deepEqual(readProfilesFile(i), {})
  } finally {
    i.cleanup()
  }
})

test("wa account delete revokes the tokens of that account before it removes it", async () => {
  const i = iso()
  const hub = await startFakeHub()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    // The daemon keeps the tokens of the account in tokens.json.
    const tokenDir = join(i.state, "wa")
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(
      join(tokenDir, "tokens.json"),
      JSON.stringify({ tokens: { t1: { id: "t1", profile: "assistant", createdAt: 1, revokedAt: null } } }),
      { mode: 0o600 },
    )
    const res = await runCliIn(i.dir, ["account", "delete", "assistant", "--profile", "human"], {
      WA_HUB_ADDR: hub.path,
      WA_TOKEN: TOKEN,
    })
    assert.equal(res.code, 0, res.stderr)
    const revoke = hub.requests.find((r) => r.method === "token.revoke")
    assert.ok(revoke, "the token was revoked")
    assert.deepEqual(revoke.params, { id: "t1" })
    assert.deepEqual(readProfilesFile(i), {})
  } finally {
    await hub.close()
    i.cleanup()
  }
})

test("the human account cannot be created, edited or deleted", async () => {
  const i = iso()
  try {
    const create = await runCliIn(i.dir, ["account", "create", "human"])
    assert.notEqual(create.code, 0)
    assert.match(create.stderr, /built into the hub/)
    const remove = await runCliIn(i.dir, ["account", "delete", "human"])
    assert.notEqual(remove.code, 0)
    assert.match(remove.stderr, /built into the hub/)
  } finally {
    i.cleanup()
  }
})

test("wa account status reports the state of the accounts", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    const res = await runCliIn(i.dir, ["account", "status", "--text"])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /assistant\s+agent\s+(unpaired|pairing|linked|warming-up|logged-out)\s+health: /)
    assert.match(res.stdout, /human\s+human\s+(unpaired|pairing|linked|warming-up|logged-out)\s+health: /)
  } finally {
    i.cleanup()
  }
})

test("wa account status refuses an account that does not exist", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "status", "nobody"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /no such account/)
  } finally {
    i.cleanup()
  }
})

test("wa token list shows the tokens the daemon keeps", async () => {
  const i = iso()
  try {
    const tokenDir = join(i.state, "wa")
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(
      join(tokenDir, "tokens.json"),
      JSON.stringify({ tokens: { t1: { id: "t1", profile: "assistant", createdAt: 1, revokedAt: null } } }),
      { mode: 0o600 },
    )
    const res = await runCliIn(i.dir, ["token", "list", "--text"])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /t1\s+assistant\s+active/)
  } finally {
    i.cleanup()
  }
})

test("wa token revoke takes a token away through the hub", async () => {
  const i = iso()
  const hub = await startFakeHub()
  try {
    const tokenDir = join(i.state, "wa")
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(
      join(tokenDir, "tokens.json"),
      JSON.stringify({ tokens: { t1: { id: "t1", profile: "assistant", createdAt: 1, revokedAt: null } } }),
      { mode: 0o600 },
    )
    const res = await runCliIn(i.dir, ["token", "revoke", "t1", "--json"], {
      WA_HUB_ADDR: hub.path,
      WA_TOKEN: TOKEN,
    })
    assert.equal(res.code, 0, res.stderr)
    const row = JSON.parse(res.stdout.trim()) as { id: string; revoked: boolean }
    assert.equal(row.id, "t1")
    assert.equal(row.revoked, true)
    const revoke = hub.requests.find((r) => r.method === "token.revoke")
    assert.ok(revoke, "the hub was asked to revoke")
  } finally {
    await hub.close()
    i.cleanup()
  }
})

test("the human token cannot be revoked", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["token", "revoke", "human"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /cannot be revoked/)
  } finally {
    i.cleanup()
  }
})

test("revoking a token that does not exist says so", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["token", "revoke", "tok_nope"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /no such token/)
  } finally {
    i.cleanup()
  }
})

test("an unknown account subcommand is refused with the usage", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "frobnicate"])
    assert.notEqual(res.code, 0)
    assert.match(res.stderr, /usage: wa account/)
  } finally {
    i.cleanup()
  }
})

test("the account commands write nothing outside the isolation", async () => {
  const i = iso()
  try {
    const res = await runCliIn(i.dir, ["account", "list", "--text"])
    assert.equal(res.code, 0, res.stderr)
    // Everything the command wrote lives under the isolation: listing does not
    // write anything at all.
    assert.equal(existsSync(join(i.config, "wa")), false)
    assert.equal(existsSync(join(i.state, "wa", "tokens.json")), false)
  } finally {
    i.cleanup()
  }
})

test("the account list shows that an account has a token", async () => {
  const i = iso()
  try {
    assert.equal((await runCliIn(i.dir, ["account", "create", "assistant", "--json"])).code, 0)
    const tokenDir = join(i.state, "wa")
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(
      join(tokenDir, "tokens.json"),
      JSON.stringify({ tokens: { t1: { id: "t1", profile: "assistant", createdAt: 1, revokedAt: null } } }),
      { mode: 0o600 },
    )
    const res = await runCliIn(i.dir, ["account", "list", "--text"])
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /assistant.*\btoken\b/)
  } finally {
    i.cleanup()
  }
})
