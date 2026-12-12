// Token store: maps bearer tokens to profiles. Agent tokens live in
// tokens.json (0600); the built-in human token lives in human.token (0600)
// and is created on first start.

import { randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface AgentToken {
  id: string
  token: string
  profile: string
  createdAt: number
  revokedAt: number | null
}

interface TokenFile {
  seq: number
  tokens: Record<string, AgentToken>
}

export type TokenIdentity =
  | { kind: "human"; id: "human"; profile: "human" }
  | { kind: "agent"; id: string; profile: string }

export interface TokenStoreOptions {
  now?: () => number
  rand?: () => string
}

export class TokenStore {
  private dir: string
  private now: () => number
  private rand: () => string
  private file: TokenFile | null = null
  private humanToken: string | null = null

  constructor(dir: string, opts: TokenStoreOptions = {}) {
    this.dir = dir
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000))
    this.rand = opts.rand ?? (() => randomBytes(24).toString("hex"))
  }

  private tokensPath(): string {
    return join(this.dir, "tokens.json")
  }

  private humanPath(): string {
    return join(this.dir, "human.token")
  }

  private load(): TokenFile {
    if (this.file) return this.file
    try {
      this.file = JSON.parse(readFileSync(this.tokensPath(), "utf8")) as TokenFile
    } catch {
      this.file = { seq: 0, tokens: {} }
    }
    return this.file as TokenFile
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileSync(this.tokensPath(), JSON.stringify(this.load(), null, 2) + "\n")
    try {
      chmodSync(this.tokensPath(), 0o600)
    } catch {
      // best effort
    }
  }

  private writeSecret(path: string, value: string): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, value + "\n")
    try {
      chmodSync(path, 0o600)
    } catch {
      // best effort
    }
  }

  /** Returns the human token, creating human.token on first start. */
  ensureHuman(): string {
    if (this.humanToken) return this.humanToken
    try {
      this.humanToken = readFileSync(this.humanPath(), "utf8").trim()
    } catch {
      this.humanToken = this.rand()
      this.writeSecret(this.humanPath(), this.humanToken)
    }
    return this.humanToken
  }

  private tokenEquals(a: string, b: string): boolean {
    const ba = Buffer.from(a)
    const bb = Buffer.from(b)
    return ba.length === bb.length && timingSafeEqual(ba, bb)
  }

  resolve(token: string): TokenIdentity | null {
    const human = this.ensureHuman()
    if (this.tokenEquals(token, human)) return { kind: "human", id: "human", profile: "human" }
    for (const t of Object.values(this.load().tokens)) {
      if (t.revokedAt === null && this.tokenEquals(token, t.token)) {
        return { kind: "agent", id: t.id, profile: t.profile }
      }
    }
    return null
  }

  create(profile: string): { id: string; token: string } {
    const f = this.load()
    const id = `t${++f.seq}`
    const token = this.rand()
    f.tokens[id] = { id, token, profile, createdAt: this.now(), revokedAt: null }
    this.save()
    return { id, token }
  }

  revoke(id: string): boolean {
    const t = this.load().tokens[id]
    if (!t || t.revokedAt !== null) return false
    t.revokedAt = this.now()
    this.save()
    return true
  }

  get(id: string): AgentToken | null {
    return this.load().tokens[id] ?? null
  }
}
