// `wa doctor`: pass/warn/fail health checks plus a PII-scrubbed diagnostics
// bundle (--bundle). Checks never read message bodies; the bundle contains
// hashed ids only (see scrub.ts).

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { chmodSecure, currentPlatform, isWindows } from "../platform.ts"
import { join } from "node:path"
import { WaSidecar, socketPath as sidecarSocketPath } from "../adapters/wa-sidecar.ts"
import { sidecarAddrPath } from "../sidecar/addr.ts"
import { HubClient, isHubError } from "../cli/hubclient.ts"
import { DEFAULT_PROFILE, socketPath, stateDir as defaultStateDir } from "../cli/paths.ts"
import { hubAddrPath } from "../hubaddr.ts"
import { loadOnboard, onboardPath, sessionDbPath } from "./onboard.ts"
import { LOGGED_OUT_MESSAGE } from "../status.ts"
import { scrubJsonl, scrubString, scrubValue } from "./scrub.ts"
import { warmupStatus, type WarmupStatus } from "./warmup.ts"

export type CheckStatus = "pass" | "warn" | "fail"

export interface DoctorCheck {
  name: string
  status: CheckStatus
  detail: string
}

export interface DoctorFacts {
  socket_path: string
  socket_exists: boolean
  state_dir: string
  profile: string
  token_file: string
  token_file_exists: boolean
  env_token_set: boolean
  hub_reachable: boolean
  connected: boolean
  send_allowed: boolean
  /** True when WhatsApp logged this device out. */
  logged_out: boolean
  hub_error?: string
}

export interface DoctorReport {
  generatedAt: string
  version: string
  checks: DoctorCheck[];
  facts: DoctorFacts
  warmup: WarmupStatus
}

export interface DoctorOptions {
  stateDir?: string
  hubSocket?: string
  sidecarSocket?: string
  profile?: string
  token?: string
  sessionDb?: string
  auditPath?: string
  version?: string
  now?: () => number
  /** The platform the checks run for; defaults to the host's. */
  platform?: string
  /** Injectable probes; tests substitute fakes. */
  hubProbe?: (socket: string, token: string | null) => Promise<Record<string, unknown>>
  sidecarProbe?: (socket: string) => Promise<{ connected: boolean }>
}

/** What the doctor knows about the linked device. */
export interface DeviceState {
  /** The hub reported a logged-out device. */
  loggedOut: boolean
  /** The hub answered, so the device state is known. */
  hubReachable: boolean
  /** The device was paired at least once (onboard.json exists). */
  paired: boolean
}

/**
 * The device check.
 *
 * A logged-out device fails: WhatsApp dropped the link and wa never re-pairs
 * on its own, so only the user can fix it. A device that was never paired
 * warns. Everything else passes.
 */
export function deviceCheck(state: DeviceState): DoctorCheck {
  if (state.loggedOut) {
    return { name: "device", status: "fail", detail: LOGGED_OUT_MESSAGE }
  }
  if (!state.paired) {
    return { name: "device", status: "warn", detail: "not paired yet; run wa pair" }
  }
  if (!state.hubReachable) {
    return { name: "device", status: "warn", detail: "device state unknown; the hub is unreachable" }
  }
  return { name: "device", status: "pass", detail: "linked and not logged out" }
}

const AUDIT_WARN_BYTES = 20 * 1024 * 1024

function modeOf(path: string): number | null {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return null
  }
}

function defaultHubProbe(socket: string, token: string | null): Promise<Record<string, unknown>> {
  const client = new HubClient({ socket, token: token ?? undefined })
  return client.call("status").then((r) => {
    client.close()
    return r && typeof r === "object" ? (r as Record<string, unknown>) : {}
  })
}

function defaultSidecarProbe(socket: string): Promise<{ connected: boolean }> {
  const sc = new WaSidecar({ path: socket, timeoutMs: 2_000 })
  return sc
    .status()
    .then((s) => ({ connected: s.connected }))
    .finally(() => sc.close())
}

function sidecarSocketDefault(): string {
  return sidecarSocketPath()
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const windows = isWindows(opts.platform ?? currentPlatform())
  const stateDir = opts.stateDir ?? defaultStateDir()
  const profile = opts.profile ?? process.env.WA_PROFILE ?? DEFAULT_PROFILE
  // Windows: the hub endpoint is the address file the daemon publishes, not
  // a socket path.
  const hubSocket = opts.hubSocket ?? (windows ? hubAddrPath() : socketPath())
  // Windows: the sidecar publishes a loopback endpoint in an address file,
  // not a socket path.
  const sidecarSocket = opts.sidecarSocket ?? (windows ? sidecarAddrPath() : sidecarSocketDefault())
  const sessionDb = opts.sessionDb ?? sessionDbPath()
  const auditPath = opts.auditPath ?? join(stateDir, "audit.jsonl")
  const now = opts.now ?? (() => Date.now())
  const tokenFile = join(stateDir, `${profile}.token`)
  const envToken = process.env.WA_TOKEN?.trim() || null
  const token = opts.token ?? envToken

  const checks: DoctorCheck[] = []
  const push = (name: string, status: CheckStatus, detail: string) => checks.push({ name, status, detail })

  // state dir
  const dirMode = modeOf(stateDir)
  if (dirMode === null) {
    push("state_dir", "warn", `${stateDir} does not exist yet`)
  } else if (windows) {
    // Windows has no POSIX modes: the per-user directory ACL is the access
    // control, so a mode check would report a false failure there.
    push("state_dir", "pass", `${stateDir} exists; access is controlled by the per-user directory ACL`)
  } else if ((dirMode & 0o077) !== 0) {
    push("state_dir", "fail", `${stateDir} mode ${dirMode.toString(8)}; expected 0700`)
  } else {
    push("state_dir", "pass", `${stateDir} mode ${dirMode.toString(8)}`)
  }

  // token file perms
  const tokMode = modeOf(tokenFile)
  const tokExists = existsSync(tokenFile)
  if (!tokExists) {
    push("token_file", envToken ? "pass" : "warn", envToken ? `${tokenFile} absent; WA_TOKEN set` : `${tokenFile} absent; no WA_TOKEN`)
  } else if (windows) {
    push("token_file", "pass", `${tokenFile} present; access is controlled by the per-user directory ACL`)
  } else if (tokMode !== 0o600) {
    push("token_file", "fail", `${tokenFile} mode ${(tokMode ?? 0).toString(8)}; expected 600`)
  } else {
    push("token_file", "pass", `${tokenFile} mode 600`)
  }

  // hub reachable
  const facts: DoctorFacts = {
    socket_path: hubSocket,
    socket_exists: existsSync(hubSocket),
    state_dir: stateDir,
    profile,
    token_file: tokenFile,
    token_file_exists: tokExists,
    env_token_set: Boolean(envToken),
    hub_reachable: false,
    connected: false,
    send_allowed: false,
    logged_out: false,
  }
  const hubProbe = opts.hubProbe ?? defaultHubProbe
  try {
    const status = await hubProbe(hubSocket, token)
    facts.hub_reachable = true
    facts.connected = status.connected === true
    facts.send_allowed = status.send_allowed === true
    facts.logged_out = status.logged_out === true
    push("hub", "pass", `reachable; connected=${facts.connected} send_allowed=${facts.send_allowed}`)
  } catch (e) {
    facts.hub_error = isHubError(e) ? e.code : e instanceof Error ? e.message : String(e)
    push("hub", "warn", `unreachable at ${hubSocket} (${facts.hub_error})`)
  }

  // sidecar socket reachable
  const sidecarProbe = opts.sidecarProbe ?? defaultSidecarProbe
  try {
    const s = await sidecarProbe(sidecarSocket)
    push("sidecar", "pass", `reachable at ${sidecarSocket}; connected=${s.connected}`)
  } catch (e) {
    push("sidecar", "warn", `unreachable at ${sidecarSocket} (${e instanceof Error ? e.message : String(e)})`)
  }

  // session.db
  const dbMode = modeOf(sessionDb)
  const dbExists = existsSync(sessionDb)
  const onboarded = loadOnboard(stateDir) !== null
  if (!dbExists) {
    push("session_db", onboarded ? "fail" : "warn", onboarded ? `${sessionDb} missing but onboard.json exists` : `${sessionDb} missing; not paired yet`)
  } else if (windows) {
    push("session_db", "pass", `${sessionDb} present`)
  } else {
    const open = dbMode !== null && (dbMode & 0o077) !== 0
    push("session_db", open ? "warn" : "pass", `${sessionDb} present, mode ${(dbMode ?? 0).toString(8)}${open ? " (group/other accessible)" : ""}`)
  }

  // onboard identity pinned
  const ob = loadOnboard(stateDir)
  if (ob) {
    push("onboard", "pass", `linkedAt ${ob.linkedAt}; identity pinned (${ob.identity.browser} on ${ob.identity.os})`)
  } else {
    push("onboard", "warn", "no onboard.json; run wa pair")
  }

  // device state
  const dc = deviceCheck({ loggedOut: facts.logged_out, hubReachable: facts.hub_reachable, paired: onboarded })
  push(dc.name, dc.status, dc.detail)

  // warmup
  const warm = warmupStatus(stateDir, now())
  push("warmup", warm.sendAllowed ? "pass" : "warn", warm.reason)

  // versions
  const version = opts.version ?? process.env.WA_VERSION ?? "dev"
  push("versions", "pass", `wa=${version} node=${process.version}`)

  // audit log size
  const auditMode = modeOf(auditPath)
  if (auditMode === null) {
    push("audit_log", "warn", `${auditPath} does not exist yet`)
  } else {
    const size = statSync(auditPath).size
    push("audit_log", size > AUDIT_WARN_BYTES ? "warn" : "pass", `${auditPath} ${size} bytes${size > AUDIT_WARN_BYTES ? " (over 20MB)" : ""}`)
  }

  return {
    generatedAt: new Date(now()).toISOString(),
    version,
    checks,
    facts,
    warmup: warm,
  }
}

export function doctorExitCode(report: DoctorReport): number {
  return report.checks.some((c) => c.status === "fail") ? 1 : 0
}

/** Write a PII-scrubbed bundle directory: hashed ids, no bodies, no phones, no tokens. */
export function writeBundle(dir: string, report: DoctorReport, stateDir: string, auditPath?: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const scrubbedChecks = report.checks.map((c) => ({ ...c, detail: scrubString(c.detail) }))
  writeFileSync(join(dir, "report.json"), JSON.stringify({ ...report, checks: scrubbedChecks }, null, 2) + "\n")
  writeFileSync(join(dir, "warmup.json"), JSON.stringify(scrubValue(report.warmup), null, 2) + "\n")
  const obPath = onboardPath(stateDir)
  if (existsSync(obPath)) {
    try {
      writeFileSync(join(dir, "onboard.json"), scrubString(readFileSync(obPath, "utf8")))
    } catch {
      // unreadable onboard.json: skip rather than fail the bundle
    }
  }
  const audit = auditPath ?? join(stateDir, "audit.jsonl")
  if (existsSync(audit)) {
    try {
      writeFileSync(join(dir, "audit.jsonl"), scrubJsonl(readFileSync(audit, "utf8")))
    } catch {
      // skip unreadable audit log
    }
  }
  try {
    chmodSecure(dir, 0o700)
  } catch {
    // best effort
  }
  return dir
}
