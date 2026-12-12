// SendGuard: TypeScript port of src/wa/policy.py. Every human send and every
// draft.approve passes through check() before the network call and record()
// after it succeeds. Clock, sleep, randomness and audit are injected.

import { readFileSync } from "node:fs"
import type { AuditPort } from "../ports.ts"

export interface SendPolicy {
  minIntervalS: number // base gap between sends
  jitterS: number // extra random 0..jitterS
  maxPerMinute: number // per-minute ceiling
  quietHours: readonly [number, number] | null // (start_h, end_h) local, e.g. [23, 8]
  allowlistFile: string | null // one chat id substring per line; null = all
}

export const DEFAULT_SEND_POLICY: SendPolicy = {
  minIntervalS: 4,
  jitterS: 4,
  maxPerMinute: 12,
  quietHours: null,
  allowlistFile: null,
}

export interface SendGuardDeps {
  policy?: Partial<SendPolicy>
  now?: () => number // monotonic-ish seconds, drives spacing and the rate window
  wallNow?: () => number // unix seconds, stamps audit entries
  localHour?: () => number // 0-23 local hour, drives quiet hours
  sleep?: (ms: number) => Promise<void>
  rand?: () => number // 0..1
  audit?: AuditPort
  /** Returns a denial reason (e.g. warmup) or null to allow; checked before every other rule. */
  gate?: () => string | null
}

export class SendDenied extends Error {}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class SendGuard {
  private policy: SendPolicy
  private now: () => number
  private wallNow: () => number
  private localHour: () => number
  private sleep: (ms: number) => Promise<void>
  private rand: () => number
  private audit: AuditPort | null
  private gate: (() => string | null) | null
  private lastSend = Number.NEGATIVE_INFINITY
  private window: number[] = []

  constructor(deps: SendGuardDeps = {}) {
    this.policy = { ...DEFAULT_SEND_POLICY, ...deps.policy }
    this.now = deps.now ?? (() => Date.now() / 1000)
    this.wallNow = deps.wallNow ?? (() => Math.floor(Date.now() / 1000))
    this.localHour = deps.localHour ?? (() => new Date().getHours())
    this.sleep = deps.sleep ?? realSleep
    this.rand = deps.rand ?? Math.random
    this.audit = deps.audit ?? null
    this.gate = deps.gate ?? null
  }

  /** Throws SendDenied when the send must not happen now. Sleeps out the spacing gap otherwise. */
  async check(chat: string): Promise<void> {
    const p = this.policy
    const blocked = this.gate ? this.gate() : null
    if (blocked) throw new SendDenied(blocked)
    if (p.allowlistFile) {
      let allowed: Set<string> | null = null
      try {
        allowed = new Set(
          readFileSync(p.allowlistFile, "utf8")
            .split("\n")
            .map((ln) => ln.trim())
            .filter((ln) => ln.length > 0),
        )
      } catch {
        allowed = null
      }
      if (allowed && allowed.size > 0) {
        const ok = [...allowed].some((a) => chat === a || chat.endsWith(a))
        if (!ok) throw new SendDenied(`chat not in allowlist ${p.allowlistFile}`)
      }
    }
    if (p.quietHours) {
      const [start, end] = p.quietHours
      const h = this.localHour()
      const inQuiet = start < end ? h >= start && h < end : h >= start || h < end
      if (inQuiet) throw new SendDenied(`quiet hours ${start}:00-${end}:00 local`)
    }
    const now = this.now()
    this.window = this.window.filter((t) => now - t < 60)
    if (this.window.length >= p.maxPerMinute) {
      throw new SendDenied(`rate limit: ${p.maxPerMinute}/min reached`)
    }
    const gap = p.minIntervalS + this.rand() * p.jitterS
    const wait = this.lastSend + gap - now
    if (wait > 0) await this.sleep(wait * 1000)
  }

  /** Call after the network send succeeded. `chatAlias` must already be redacted. */
  record(chatAlias: string, actor: string, size?: number): void {
    const now = this.now()
    this.lastSend = now
    this.window.push(now)
    this.audit?.record({
      ts: this.wallNow(),
      actor,
      action: "send",
      chatAlias,
      size,
      allowed: true,
    })
  }
}
