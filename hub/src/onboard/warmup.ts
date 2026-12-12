// Warmup policy: read-only for the first days after linking so a fresh
// companion device behaves like a human catching up, not a bot.
// WA_WARMUP_DAYS overrides the default (2); 0 disables warmup entirely.
// No onboard.json means the account was never onboarded here: not in warmup.

import { loadOnboard } from "./onboard.ts"

const DAY_MS = 86_400_000
const DEFAULT_WARMUP_DAYS = 2

export interface WarmupStatus {
  linkedAt: string | null
  daysSince: number | null // whole days since linkedAt; null when not onboarded
  sendAllowed: boolean
  reason: string
}

export function warmupDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.WA_WARMUP_DAYS
  if (raw === undefined || raw === "") return DEFAULT_WARMUP_DAYS
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_WARMUP_DAYS
  return Math.floor(n)
}

export function warmupStatus(stateDir: string, now: number = Date.now()): WarmupStatus {
  const state = loadOnboard(stateDir)
  if (!state) {
    return { linkedAt: null, daysSince: null, sendAllowed: true, reason: "no onboard.json; not in warmup" }
  }
  const linked = Date.parse(state.linkedAt)
  const daysSince = Number.isFinite(linked) ? Math.max(0, Math.floor((now - linked) / DAY_MS)) : 0
  const days = warmupDays()
  if (days === 0) {
    return { linkedAt: state.linkedAt, daysSince, sendAllowed: true, reason: "warmup disabled (WA_WARMUP_DAYS=0)" }
  }
  if (daysSince < days) {
    return {
      linkedAt: state.linkedAt,
      daysSince,
      sendAllowed: false,
      reason: `warmup day ${daysSince + 1} of ${days}: read-only`,
    }
  }
  return {
    linkedAt: state.linkedAt,
    daysSince,
    sendAllowed: true,
    reason: `warmup complete (${daysSince}d >= ${days}d)`,
  }
}
