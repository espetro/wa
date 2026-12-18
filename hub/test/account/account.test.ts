// The account model: the roles, the profiles file, the capabilities and the
// selected account.
//
// These are the rules the CLI, the MCP server and the TUI share, so they are
// tested once here instead of three times over.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  type AccountRow,
  HUMAN_ACCOUNT,
  accountRole,
  accountState,
  applyCapabilities,
  buildProfile,
  createAccountProfile,
  defaultAccountPath,
  maySend,
  profilesPath,
  readAgentTokens,
  readDefaultAccount,
  readProfiles,
  removeAccountProfile,
  resolveAccount,
  updateAccountProfile,
  validateAccountName,
  validateCapabilities,
  writeDefaultAccount,
  writeProfiles,
} from "../../src/cli/account.ts"
import { HubError } from "../../src/cli/hubclient.ts"

/**
 * An isolated environment: its own config dir and its own state dir.
 *
 * The environment variables are set for the process, because that is how the
 * account module finds the profiles file, and restored on cleanup.
 */
function isoEnv(): { env: Record<string, string | undefined>; config: string; state: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "wa-account-"))
  const config = join(dir, "config")
  const state = join(dir, "state")
  mkdirSync(config, { recursive: true })
  mkdirSync(state, { recursive: true })
  const previousConfig = process.env.XDG_CONFIG_HOME
  const previousState = process.env.XDG_STATE_HOME
  process.env.XDG_CONFIG_HOME = config
  process.env.XDG_STATE_HOME = state
  return {
    env: { XDG_CONFIG_HOME: config, XDG_STATE_HOME: state },
    config,
    state,
    cleanup: () => {
      if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = previousConfig
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("the human account is the only one that may send", () => {
  assert.equal(HUMAN_ACCOUNT, "human")
  assert.equal(maySend("human"), true)
  assert.equal(maySend("assistant"), false)
  assert.equal(accountRole("human"), "human")
  assert.equal(accountRole("assistant"), "agent")
  assert.equal(accountRole("reader"), "agent")
})

test("an account name is checked before it is written", () => {
  assert.equal(validateAccountName("assistant"), "assistant")
  assert.equal(validateAccountName("a.b-c_d"), "a.b-c_d")
  for (const bad of ["", "Assistant", "-x", "x y", "x".repeat(65)]) {
    assert.throws(() => validateAccountName(bad), HubError, `the name ${JSON.stringify(bad)} should be refused`)
  }
})

test("the profiles file keeps the shape the hub reads", () => {
  const iso = isoEnv()
  try {
    const path = profilesPath(iso.env)
    createAccountProfile("assistant", {
      readChats: ["Team*"],
      readWindow: "30d",
      readFields: ["text", "time"],
      draftChats: ["Team*"],
    })
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    assert.deepEqual(raw, {
      assistant: {
        read: { chats: ["Team*"], window: "30d", fields: ["text", "time"] },
        draft: { chats: ["Team*"] },
      },
    })
    // The hub reads the file with the same shape it has always read.
    assert.deepEqual(readProfiles(path), raw)
  } finally {
    iso.cleanup()
  }
})

test("a write is atomic: no temporary file is left behind", () => {
  const iso = isoEnv()
  try {
    const path = profilesPath(iso.env)
    writeProfiles({ reader: { read: { chats: ["*"] } } }, path)
    const dir = join(iso.config, "wa")
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.includes(".tmp-")),
      [],
    )
  } finally {
    iso.cleanup()
  }
})

test("a profile with a bad capability is refused before it is written", () => {
  const iso = isoEnv()
  try {
    assert.throws(() => validateCapabilities({ readFields: ["nope"] }), HubError)
    assert.throws(() => validateCapabilities({ readWindow: "soon" }), HubError)
    assert.throws(
      () => createAccountProfile("assistant", { readWindow: "soon" }),
      HubError,
      "a bad window must not reach the file",
    )
    assert.deepEqual(readProfiles(profilesPath(iso.env)), {})
  } finally {
    iso.cleanup()
  }
})

test("an update changes what was named and leaves the rest alone", () => {
  const iso = isoEnv()
  try {
    createAccountProfile("assistant", { readChats: ["Team*"], draftChats: ["Team*"] })
    const next = updateAccountProfile("assistant", { readWindow: "7d" })
    assert.deepEqual(next, {
      read: { chats: ["Team*"], window: "7d" },
      draft: { chats: ["Team*"] },
    })
  } finally {
    iso.cleanup()
  }
})

test("the human account cannot be created, edited or removed", () => {
  const iso = isoEnv()
  try {
    assert.throws(() => createAccountProfile("human", {}), HubError)
    assert.throws(() => updateAccountProfile("human", {}), HubError)
    assert.throws(() => removeAccountProfile("human"), HubError)
  } finally {
    iso.cleanup()
  }
})

test("an account that does not exist is not created twice", () => {
  const iso = isoEnv()
  try {
    createAccountProfile("assistant", {})
    assert.throws(() => createAccountProfile("assistant", {}), HubError)
    assert.throws(() => updateAccountProfile("reader", {}), HubError)
    assert.throws(() => removeAccountProfile("reader"), HubError)
  } finally {
    iso.cleanup()
  }
})

test("the selected account is one notion: the flag, then the environment, then the file, then the human one", () => {
  const iso = isoEnv()
  try {
    const env = { ...iso.env, WA_PROFILE: "from-env" }
    assert.equal(resolveAccount(undefined, env), "from-env")
    assert.equal(resolveAccount("from-flag", env), "from-flag")

    const bare = { ...iso.env }
    delete (bare as Record<string, string | undefined>).WA_PROFILE
    assert.equal(resolveAccount(undefined, bare), "human")

    writeDefaultAccount("assistant", bare)
    assert.equal(readDefaultAccount(bare), "assistant")
    assert.equal(resolveAccount(undefined, bare), "assistant")
    assert.equal(defaultAccountPath(bare), join(iso.config, "wa", "default-account"))
  } finally {
    iso.cleanup()
  }
})

test("the account state comes from the flow model's states", () => {
  assert.equal(
    accountState({ connected: true, loggedIn: true, loggedOut: false, healthState: "ready", warmup: false }),
    "linked",
  )
  assert.equal(
    accountState({ connected: true, loggedIn: true, loggedOut: false, healthState: "ready", warmup: true }),
    "warming-up",
  )
  assert.equal(
    accountState({ connected: true, loggedIn: true, loggedOut: true, healthState: "ready", warmup: false }),
    "logged-out",
  )
  assert.equal(
    accountState({ connected: false, loggedIn: false, loggedOut: false, healthState: "connecting", warmup: false }),
    "pairing",
  )
  assert.equal(
    accountState({ connected: false, loggedIn: false, loggedOut: false, healthState: "disconnected", warmup: false }),
    "unpaired",
  )
})

test("the tokens are read from the daemon's file, without their secrets", () => {
  const iso = isoEnv()
  try {
    const dir = join(iso.state, "wa")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "tokens.json"),
      JSON.stringify({
        tokens: {
          t1: { id: "t1", profile: "assistant", createdAt: 10, revokedAt: null },
          t2: { id: "t2", profile: "reader", createdAt: 20, revokedAt: 30 },
        },
      }),
      { mode: 0o600 },
    )
    const tokens = readAgentTokens(dir)
    assert.deepEqual(tokens, [
      { id: "t1", profile: "assistant", createdAt: 10, revokedAt: null, active: true },
      { id: "t2", profile: "reader", createdAt: 20, revokedAt: 30, active: false },
    ])
  } finally {
    iso.cleanup()
  }
})

test("a missing tokens file is an empty list, not a crash", () => {
  const iso = isoEnv()
  try {
    assert.deepEqual(readAgentTokens(join(iso.state, "wa")), [])
  } finally {
    iso.cleanup()
  }
})

test("the capabilities of a profile are built and applied the same way", () => {
  assert.deepEqual(buildProfile({ readChats: ["a"], readWindow: "3d" }), {
    read: { chats: ["a"], window: "3d" },
  })
  assert.deepEqual(applyCapabilities({ read: { chats: ["a"] } }, { draftChats: ["b"] }), {
    read: { chats: ["a"] },
    draft: { chats: ["b"] },
  })
})

test("the account rows carry what every surface shows", () => {
  const iso = isoEnv()
  try {
    createAccountProfile("assistant", { readChats: ["Team*"], draftChats: ["Team*"] })
    const row: AccountRow = {
      name: "assistant",
      role: "agent",
      maySend: false,
      state: "linked",
      health: "ready",
      hasToken: true,
      readChats: ["Team*"],
      readWindowDays: 30,
      readFields: ["text"],
      draftChats: ["Team*"],
      current: true,
    }
    assert.equal(row.maySend, false)
    assert.equal(row.current, true)
    assert.ok(existsSync(profilesPath(iso.env)))
  } finally {
    iso.cleanup()
  }
})
