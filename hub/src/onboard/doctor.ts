// `wa doctor`: pass/warn/fail health checks plus a PII-scrubbed diagnostics
// bundle (--bundle). Checks never read message bodies; the bundle contains
// hashed ids only (see scrub.ts).
//
// Every WARN and FAIL line ends with the exact command that repairs it. A
// diagnostic that only says "something is wrong" costs the owner a round
// trip; the doctor has to name the problem and the way out.
//
// The device line is decided by the live link state, not by the record of a
// link that happened once. An onboard.json says that this install was
// onboarded; it does not say that the device is linked right now, and it
// stays true after WhatsApp logs the device out. The live facts are the
// `paired` and `logged_out` the hub reports, and the sidecar's own answer
// when the hub cannot be reached. Every other line has to agree with them:
// a doctor that says "linked" on one line and "no device is linked" on the
// next has not told the owner anything.

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { chmodSecure, currentPlatform, isWindows } from "../platform.ts"
import { dirname, join } from "node:path"
import { WaSidecar } from "../adapters/wa-sidecar.ts"
import { HubClient, isHubError } from "../cli/hubclient.ts"
import { DEFAULT_PROFILE, hubAddrPath, sidecarAddrPath, stateDir as defaultStateDir } from "../cli/paths.ts"
import { sidecarHolder, type SidecarHolder } from "../cli/sidecar.ts"
import {
  describeEndpointState,
  endpointRepairCommand,
  probeEndpoint,
  type EndpointState,
  type EndpointStateKind,
} from "../hubaddr.ts"
import { probeSidecarEndpoint } from "../sidecar/addr.ts"
import { loadOnboard, onboardPath, sessionDbPath } from "./onboard.ts"
import {
  PAIR_COMMAND,
  PAIR_FORCE_COMMAND,
  isLinkStateKind,
  linkState,
  linkStateOfKind,
  noLinkedSession,
  repairSentence,
  type LinkFact,
  type LinkState,
  type LinkStateKind,
} from "../linkstate.ts"
import { scrubJsonl, scrubString, scrubValue } from "./scrub.ts"
import { warmupStatus, WARMUP_WHY, type WarmupStatus } from "./warmup.ts"
import { waVersion } from "../version.ts"

export type CheckStatus = "pass" | "warn" | "fail"

/** The commands the doctor points at. */
export const NEXT_DAEMON_START = "wa daemon start"
export const NEXT_SIDECAR_RESTART = "wa sidecar restart"
/** The pair command, from the shared link state: one source for every surface. */
export const NEXT_PAIR = PAIR_COMMAND
export const NEXT_PAIR_FORCE = PAIR_FORCE_COMMAND
export const NEXT_DOCTOR = "wa doctor"

export interface DoctorCheck {
  name: string
  status: CheckStatus
  detail: string
}

export interface DoctorFacts {
  /** The hub's published endpoint file. */
  hub_endpoint_path: string
  /** What a client finds at that endpoint: missing, unreadable, published, refused or alive. */
  hub_endpoint_state: EndpointStateKind
  /** Why the endpoint state is what it is; empty when there is nothing to add. */
  hub_endpoint_detail: string
  /** The sidecar's published endpoint file. */
  sidecar_endpoint_path: string
  /** What a client finds at the sidecar's endpoint. */
  sidecar_endpoint_state: EndpointStateKind
  /** Why the sidecar endpoint state is what it is; empty when there is nothing to add. */
  sidecar_endpoint_detail: string
  state_dir: string
  profile: string
  token_file: string
  token_file_exists: boolean
  env_token_set: boolean
  hub_reachable: boolean
  connected: boolean
  send_allowed: boolean
  /**
   * True when there is no linked session. It is the same fact as the health
   * state `logged_out` ("no linked session: pair first"), so the doctor and
   * the health state of the same box cannot disagree.
   */
  logged_out: boolean
  /**
   * The live link state of the device: linked, was_linked, never_linked or
   * unknown. It is the one decision the doctor, the status and the pair flow
   * share.
   */
  link_state: LinkStateKind
  /**
   * The live link state of the device: true when a device is linked right
   * now, false when the store holds no linked device, and null when nothing
   * knows, because the hub and the sidecar did not answer.
   */
  paired: boolean | null
  /** The sidecar state: connected, up (but not linked), unreachable or unknown. */
  sidecar_state: "connected" | "up" | "unreachable" | "unknown"
  /** Where the session database really lives. */
  session_db: string
  /** The directory that holds the session database. */
  session_db_dir: string
  /** The pid of a live sidecar that holds the endpoint, when there is one. */
  sidecar_pid: number | null
  hub_error?: string
  sidecar_error?: string
}

export interface DoctorReport {
  generatedAt: string
  version: string
  checks: DoctorCheck[]
  facts: DoctorFacts
  warmup: WarmupStatus
}

/**
 * The fields the doctor reads from the hub's status reply.
 *
 * The reply carries more than this, the profile and the reason and the
 * action among them, so the shape keeps an index signature: the doctor
 * reads four named fields and ignores the rest. Naming them keeps the
 * reads typed, which is what keeps the compiled binary on the static
 * tier: a property read off an untyped record is a dynamic read.
 */
export interface HubStatusFacts {
  connected?: boolean
  send_allowed?: boolean
  logged_out?: boolean
  paired?: boolean
  /** The link state the hub decided. */
  link_state?: string
  /** The health state of the client, as the hub sees it. */
  state?: string
  [key: string]: unknown
}

export interface DoctorOptions {
  stateDir?: string
  /** The hub's endpoint file. Default: `$WA_HUB_ADDR`, else `<state dir>/hub.addr`. */
  hubEndpoint?: string
  /** The sidecar's endpoint file. Default: `$WA_SIDECAR_ADDR`, else `<state dir>/sidecar.addr`. */
  sidecarEndpoint?: string
  profile?: string
  token?: string
  sessionDb?: string
  auditPath?: string
  version?: string
  now?: () => number
  /** The platform the checks run for; defaults to the host's. */
  platform?: string
  /** Injectable probes; tests substitute fakes. */
  hubProbe?: (endpoint: string, token: string | null) => Promise<HubStatusFacts>
  sidecarProbe?: (endpoint: string) => Promise<{ connected: boolean; paired?: boolean; loggedOut?: boolean }>
  /** The endpoint probe; tests substitute fakes. */
  endpointProbe?: (path: string) => Promise<EndpointState>
  /** The sidecar endpoint probe; tests substitute fakes. */
  sidecarEndpointProbe?: (path: string) => Promise<EndpointState>
  /** Injectable holder lookup; tests substitute fakes. */
  sidecarHolderProbe?: (endpoint: string) => Promise<SidecarHolder | null>
}

/**
 * What the doctor knows about the linked device.
 *
 * The link state is the one decision: it says whether a device is linked
 * right now, whether one was linked once and the link is gone, whether none
 * was ever linked, or whether nothing could be reached. The hub's status
 * reply carries it; the sidecar's own answer and the onboarding record are
 * the fallback.
 */
export interface DeviceState {
  /** The link state. */
  link: LinkState
  /** The hub answered, so the device state is known. */
  hubReachable: boolean
  /** WhatsApp is connected to the sidecar right now; null when nothing knows. */
  connected: boolean | null
  /** Where the onboarding record is, when there is one. */
  recordPath?: string | null
}

/**
 * The command that links a device on this machine.
 *
 * `wa pair` refuses to replace a device that was linked, so on an install
 * that was linked before the command is `wa pair --force`. A doctor that
 * names the refused command breaks its own rule: the last words of a WARN or
 * a FAIL are the command that fixes it.
 */
export function pairCommand(wasLinked: boolean): string {
  return wasLinked ? NEXT_PAIR_FORCE : NEXT_PAIR
}

/**
 * The repair for a device that is not linked, in the words the doctor ends a
 * line with. It comes from the link state, so the doctor and the status
 * cannot name different commands. On an install that was linked before, the
 * phone still shows the old device, so the human unlinks it there before wa
 * links again.
 */
export function relinkRepair(link: LinkState): string {
  return repairSentence(link)
}

/**
 * The device check.
 *
 * A device that was linked once and lost its link fails: only the user can
 * fix it. A device that was never linked warns, and the repair is a pairing.
 * Only a live linked device passes. A device whose state nothing knows warns
 * too, and says which component to look at.
 */
export function deviceCheck(state: DeviceState): DoctorCheck {
  const link = state.link
  const relink = relinkRepair(link)
  if (link.kind === "linked") {
    if (state.connected === false) {
      // The device was paired, but WhatsApp is not connected through the
      // sidecar: the store is fine and the link is not.
      return {
        name: "device",
        status: "warn",
        detail: `the device is paired but WhatsApp is not connected. Next: ${NEXT_SIDECAR_RESTART}`,
      }
    }
    return { name: "device", status: "pass", detail: "linked and not logged out" }
  }
  if (link.kind === "was_linked") {
    // The link is gone. The record of the install may still be there, so the
    // repair is a re-link and the command depends on what the link state says.
    return {
      name: "device",
      status: "fail",
      detail: `${link.loggedOut ? "WhatsApp logged this device out" : "no device is linked right now; the link is gone"}; wa never re-pairs on its own. Next: ${relink}`,
    }
  }
  if (link.kind === "never_linked") {
    // No device was ever linked here, so there is nothing to unlink on the
    // phone and nothing was logged out.
    return {
      name: "device",
      status: "warn",
      detail: `not paired yet; no device was ever linked on this install. Next: ${relink}`,
    }
  }
  if (!state.hubReachable) {
    return {
      name: "device",
      status: "warn",
      detail: `device state unknown; the hub is unreachable.${recordFallback(state)} Next: ${NEXT_DAEMON_START}`,
    }
  }
  return {
    name: "device",
    status: "warn",
    detail: `device state unknown; the sidecar did not say whether a device is linked.${recordFallback(state)} Next: ${NEXT_SIDECAR_RESTART}`,
  }
}

/**
 * What the onboarding record says, when the live fact is missing.
 *
 * The record is the fallback: it does not say that a device is linked right
 * now, so the state stays unknown, but it says a device was linked once,
 * and that is what picks the pairing command. The doctor says which
 * fallback it used and where it is, so nobody has to guess.
 */
function recordFallback(state: DeviceState): string {
  if (!state.link.wasLinked || !state.recordPath) return ""
  return ` The onboarding record (${state.recordPath}) says a device was linked once, so the repair is \`${state.link.repair}\`.`
}

const AUDIT_WARN_BYTES = 20 * 1024 * 1024

function modeOf(path: string): number | null {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return null
  }
}

function defaultHubProbe(endpoint: string, token: string | null): Promise<HubStatusFacts> {
  const client = new HubClient({ socket: endpoint, token: token ?? undefined })
  return client.call("status").then((r) => {
    client.close()
    return r && typeof r === "object" ? (r as HubStatusFacts) : {}
  })
}

function defaultSidecarProbe(endpoint: string): Promise<{ connected: boolean; paired?: boolean; loggedOut?: boolean }> {
  // No retries: the doctor has to report the state now, not after a wait.
  const sc = new WaSidecar({ path: endpoint, timeoutMs: 2_000 })
  return sc
    .status()
    .then((s) => ({ connected: s.connected, paired: s.paired, loggedOut: s.loggedOut === true }))
    .finally(() => sc.close())
}

/**
 * The live link fact, and where it came from.
 *
 * The hub's status reply is the source: it reads the fact from the sidecar
 * and already knows the pairing record. The sidecar's own answer is the
 * fallback for when the hub cannot be reached. When nothing answers, the
 * pairing record is the only evidence there is, and the caller says so.
 */
export type { LinkFact } from "../linkstate.ts"

/**
 * Reads the live link fact.
 *
 * The pair flow uses it to decide whether it refuses: a device that is
 * linked right now is never replaced without `--force`, and the fact that
 * says so comes from the same place the doctor reads it from.
 */
export async function probeLinkFact(opts: {
  hubEndpoint?: string
  sidecarEndpoint?: string
  token?: string | null
  hubProbe?: (endpoint: string, token: string | null) => Promise<HubStatusFacts>
  sidecarProbe?: (endpoint: string) => Promise<{ connected: boolean; paired?: boolean; loggedOut?: boolean }>
}): Promise<LinkFact> {
  const hubEndpoint = opts.hubEndpoint ?? hubAddrPath()
  const sidecarEndpoint = opts.sidecarEndpoint ?? sidecarAddrPath()
  const hubProbe = opts.hubProbe ?? defaultHubProbe
  const sidecarProbe = opts.sidecarProbe ?? defaultSidecarProbe
  try {
    const status = await hubProbe(hubEndpoint, opts.token ?? null)
    if (typeof status.paired === "boolean") return { paired: status.paired, source: "hub" }
    // A hub that sends the link state knows the answer even when the
    // sidecar is old and does not report `paired`.
    if (status.link_state === "linked") return { paired: true, source: "hub" }
    if (status.link_state === "never_linked" || status.link_state === "was_linked") {
      return { paired: false, source: "hub" }
    }
  } catch {
    // The hub could not answer: the sidecar's own answer is the fallback.
  }
  try {
    const s = await sidecarProbe(sidecarEndpoint)
    if (typeof s.paired === "boolean") return { paired: s.paired, source: "sidecar" }
  } catch {
    // Nothing answered: the pairing record is the only evidence left.
  }
  return { paired: null, source: "none" }
}

/** The command that repairs an endpoint state, or nothing when it needs none. */
function endpointNext(state: EndpointState): string {
  const repair = endpointRepairCommand(state)
  return repair ? ` Next: ${repair}` : ""
}

/**
 * The command that repairs the sidecar's endpoint state.
 *
 * The sidecar is its own process: the repair is the sidecar command, not the
 * daemon one.
 */
function sidecarEndpointNext(state: EndpointState): string {
  if (state.kind === "alive") return ""
  if (state.kind === "unreadable") {
    return ` Next: ${NEXT_DOCTOR} --bundle <dir> (the endpoint file ${state.path} cannot be read)`
  }
  return ` Next: ${NEXT_SIDECAR_RESTART}`
}

/** The status an endpoint state earns: alive passes, everything else warns. */
function endpointStatus(state: EndpointState): CheckStatus {
  return state.kind === "alive" ? "pass" : "warn"
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const windows = isWindows(opts.platform ?? currentPlatform())
  const stateDir = opts.stateDir ?? defaultStateDir()
  const profile = opts.profile ?? process.env.WA_PROFILE ?? DEFAULT_PROFILE
  const hubEndpoint = opts.hubEndpoint ?? hubAddrPath()
  const sidecarEndpoint = opts.sidecarEndpoint ?? sidecarAddrPath()
  const sessionDb = opts.sessionDb ?? sessionDbPath()
  const sessionDbDir = dirname(sessionDb)
  const auditPath = opts.auditPath ?? join(stateDir, "audit.jsonl")
  const now = opts.now ?? (() => Date.now())
  const tokenFile = join(stateDir, `${profile}.token`)
  const envToken = process.env.WA_TOKEN?.trim() || null
  const token = opts.token ?? envToken

  const checks: DoctorCheck[] = []
  const push = (name: string, status: CheckStatus, detail: string) => checks.push({ name, status, detail })

  // state dir: tokens, audit log and onboarding. The device keys live in the
  // session database, which has its own directory and its own check.
  const dirMode = modeOf(stateDir)
  if (dirMode === null) {
    push("state_dir", "warn", `${stateDir} does not exist yet. Next: ${NEXT_DAEMON_START}`)
  } else if (windows) {
    // Windows has no POSIX modes: the per-user directory ACL is the access
    // control, so a mode check would report a false failure there.
    push("state_dir", "pass", `${stateDir} exists; access is controlled by the per-user directory ACL`)
  } else if ((dirMode & 0o077) !== 0) {
    push(
      "state_dir",
      "fail",
      `${stateDir} mode ${dirMode.toString(8)}; expected 0700 (tokens and audit log live here; the device keys live in ${sessionDb}). Next: chmod 700 ${stateDir}`,
    )
  } else {
    push(
      "state_dir",
      "pass",
      `${stateDir} mode ${dirMode.toString(8)} (tokens, audit log and onboarding; the device keys live in ${sessionDb})`,
    )
  }

  // token file perms
  const tokMode = modeOf(tokenFile)
  const tokExists = existsSync(tokenFile)
  if (!tokExists) {
    push(
      "token_file",
      envToken ? "pass" : "warn",
      envToken
        ? `${tokenFile} absent; WA_TOKEN set`
        : `${tokenFile} absent; no WA_TOKEN. Next: ${NEXT_DAEMON_START}`,
    )
  } else if (windows) {
    push("token_file", "pass", `${tokenFile} present; access is controlled by the per-user directory ACL`)
  } else if (tokMode !== 0o600) {
    push(
      "token_file",
      "fail",
      `${tokenFile} mode ${(tokMode ?? 0).toString(8)}; expected 600. Next: chmod 600 ${tokenFile}`,
    )
  } else {
    push("token_file", "pass", `${tokenFile} mode 600`)
  }

  // The hub's published endpoint: what a client finds there.
  const facts: DoctorFacts = {
    hub_endpoint_path: hubEndpoint,
    hub_endpoint_state: "missing",
    hub_endpoint_detail: "",
    sidecar_endpoint_path: sidecarEndpoint,
    sidecar_endpoint_state: "missing",
    sidecar_endpoint_detail: "",
    state_dir: stateDir,
    profile,
    token_file: tokenFile,
    token_file_exists: tokExists,
    env_token_set: Boolean(envToken),
    hub_reachable: false,
    connected: false,
    send_allowed: false,
    logged_out: false,
    link_state: "unknown",
    paired: null,
    sidecar_state: "unknown",
    session_db: sessionDb,
    session_db_dir: sessionDbDir,
    sidecar_pid: null,
  }

  // The endpoint file is the truth about where the hub listens. The five
  // states are told apart, because the repairs differ.
  const endpointProbe = opts.endpointProbe ?? probeEndpoint
  try {
    const state = await endpointProbe(hubEndpoint)
    facts.hub_endpoint_state = state.kind
    facts.hub_endpoint_detail = state.detail ?? ""
    push(
      "hub_endpoint",
      endpointStatus(state),
      `${describeEndpointState(state)}${endpointNext(state)}`,
    )
  } catch (e) {
    facts.hub_endpoint_state = "unreadable"
    facts.hub_endpoint_detail = e instanceof Error ? e.message : String(e)
    push(
      "hub_endpoint",
      "warn",
      `the endpoint file ${hubEndpoint} cannot be read: ${facts.hub_endpoint_detail}. Next: ${NEXT_DOCTOR}`,
    )
  }

  // hub reachable
  const hubProbe = opts.hubProbe ?? defaultHubProbe
  let hubStatus: HubStatusFacts | null = null
  try {
    const status = await hubProbe(hubEndpoint, token)
    hubStatus = status
    facts.hub_reachable = true
    facts.connected = status.connected === true
    facts.send_allowed = status.send_allowed === true
    facts.logged_out = status.logged_out === true
    push("hub", "pass", `reachable; connected=${facts.connected} send_allowed=${facts.send_allowed}`)
  } catch (e) {
    const code = isHubError(e) ? e.code : e instanceof Error ? e.message : String(e)
    facts.hub_error = code
    // Without a token the hub is never even contacted: saying "unreachable"
    // would blame the daemon for a missing token file.
    if (code === "denied" && !tokExists && !envToken) {
      push(
        "hub",
        "warn",
        `not probed: no token for profile ${JSON.stringify(profile)} at ${tokenFile}. Next: ${NEXT_DAEMON_START}`,
      )
    } else {
      push(
        "hub",
        "warn",
        `unreachable at ${hubEndpoint} (${code}); the hub daemon is not answering. Next: ${NEXT_DAEMON_START}`,
      )
    }
  }

  // The sidecar's published endpoint: the same five states.
  const sidecarEndpointProbe = opts.sidecarEndpointProbe ?? probeSidecarEndpoint
  try {
    const state = await sidecarEndpointProbe(sidecarEndpoint)
    facts.sidecar_endpoint_state = state.kind
    facts.sidecar_endpoint_detail = state.detail ?? ""
    push(
      "sidecar_endpoint",
      endpointStatus(state),
      `${describeEndpointState(state)}${sidecarEndpointNext(state)}`,
    )
  } catch (e) {
    facts.sidecar_endpoint_state = "unreadable"
    facts.sidecar_endpoint_detail = e instanceof Error ? e.message : String(e)
    push(
      "sidecar_endpoint",
      "warn",
      `the endpoint file ${sidecarEndpoint} cannot be read: ${facts.sidecar_endpoint_detail}. Next: ${NEXT_SIDECAR_RESTART}`,
    )
  }

  // The record of a link that happened once: the onboard.json. It is
  // history, not state, and it does not say that a device is linked right
  // now. It does decide which pairing command works: `wa pair` refuses to
  // replace a device that was linked, and the record is the evidence of
  // that. The session database file is not evidence of anything: every
  // sidecar start creates it.
  const dbMode = modeOf(sessionDb)
  const dbExists = existsSync(sessionDb)
  const dbDirMode = modeOf(sessionDbDir)
  const onboarded = loadOnboard(stateDir) !== null

  // sidecar: three different failures, three different repairs
  const sidecarProbe = opts.sidecarProbe ?? defaultSidecarProbe
  const holderProbe = opts.sidecarHolderProbe ?? sidecarHolder
  const holder = await holderProbe(sidecarEndpoint)
  facts.sidecar_pid = holder?.pid ?? null
  let sidecarConnected: boolean | null = null
  let sidecarPaired: boolean | null = null
  let sidecarLoggedOut: boolean | null = null
  let sidecarError: string | null = null
  try {
    const s = await sidecarProbe(sidecarEndpoint)
    sidecarConnected = s.connected === true
    sidecarPaired = typeof s.paired === "boolean" ? s.paired : null
    sidecarLoggedOut = s.loggedOut === undefined ? null : s.loggedOut
  } catch (e) {
    facts.sidecar_error = e instanceof Error ? e.message : String(e)
    sidecarError = facts.sidecar_error
  }

  // The live link state. The hub's status reply is the source, because the
  // hub reads it from the sidecar; the sidecar's own answer is the fallback
  // for when the hub could not be reached.
  const hubPaired = typeof hubStatus?.paired === "boolean" ? hubStatus.paired : null
  const hubConnected = typeof hubStatus?.connected === "boolean" ? hubStatus.connected : null
  const connected = hubConnected !== null ? hubConnected : sidecarConnected
  const paired = hubPaired !== null ? hubPaired : sidecarPaired !== null ? sidecarPaired : connected === true ? true : null
  facts.paired = paired
  // A device is live when it is paired and WhatsApp is connected through it.
  const linked = paired === true && connected !== false

  // The link state: one decision, shared with the status reply, the health
  // hint and the pair flow. The hub's reply carries the decision when the
  // hub answered; otherwise the sidecar's own answer and the onboarding
  // record are the fallback.
  const hubLinkKind = isLinkStateKind(hubStatus?.link_state) ? hubStatus.link_state : null
  const link = hubLinkKind !== null
    ? linkStateOfKind(hubLinkKind, {
        paired,
        record: onboarded,
        loggedOut: sidecarLoggedOut === true,
      })
    : linkState({
        paired,
        // Against a hub that does not send a link state, `logged_out` means
        // what it always meant: WhatsApp dropped the link.
        loggedOut: sidecarLoggedOut === true || hubStatus?.logged_out === true,
        record: onboarded,
      })
  facts.link_state = link.kind
  // The doctor must not disagree with the health state about the same box:
  // `logged_out` here means the same thing as the health state's
  // `logged_out`, which is "no linked session: pair first".
  facts.logged_out = noLinkedSession(link)
  const relink = relinkRepair(link)

  if (sidecarError === null) {
    if (sidecarLoggedOut === true) {
      // The sidecar is fine; WhatsApp dropped the link. Saying "no device
      // is linked" here would be true but vague, and the device line below
      // says the sharper thing, so the two would read as two problems.
      facts.sidecar_state = "up"
      push(
        "sidecar",
        "warn",
        `reachable at ${sidecarEndpoint} but WhatsApp logged this device out; the sidecar is fine, the link is gone. ` +
          `Next: ${relink}`,
      )
    } else if (sidecarConnected === true) {
      facts.sidecar_state = "connected"
      push("sidecar", "pass", `reachable at ${sidecarEndpoint}; connected to WhatsApp`)
    } else if (sidecarPaired === false) {
      // The sidecar answers and no device is linked: the link is missing, so
      // the repair is a pairing, not a restart, and the pairing command
      // comes from the link state.
      facts.sidecar_state = "up"
      push(
        "sidecar",
        "warn",
        `reachable at ${sidecarEndpoint} but no device is linked; the sidecar is fine, the phone link is missing. ` +
          `Next: ${relink}`,
      )
    } else {
      facts.sidecar_state = "up"
      push(
        "sidecar",
        "warn",
        `reachable at ${sidecarEndpoint} but WhatsApp is not connected; the sidecar is fine, the phone link is not. Next: ${NEXT_SIDECAR_RESTART}`,
      )
    }
  } else {
    facts.sidecar_state = "unreachable"
    const holderNote = holder
      ? `; the sidecar process ${holder.pid} is alive, but its endpoint file is gone`
      : ""
    push(
      "sidecar",
      "warn",
      `nothing answers at ${sidecarEndpoint}${holderNote} (${sidecarError}); nothing can reach the sidecar. Next: ${NEXT_SIDECAR_RESTART}`,
    )
  }

  // session.db: the file holds the device keys, and its directory must not be
  // traversable by anyone else.
  const dbWide = dbMode !== null && (dbMode & 0o077) !== 0
  const dbDirWide = dbDirMode !== null && (dbDirMode & 0o077) !== 0
  if (!dbExists) {
    push(
      "session_db",
      onboarded ? "fail" : "warn",
      onboarded
        ? `${sessionDb} is missing but onboard.json exists; the device keys are gone. Next: \`${link.repair}\``
        : `${sessionDb} does not exist yet; not paired. Next: \`${link.repair}\``,
    )
  } else if (windows) {
    push("session_db", "pass", `${sessionDb} present`)
  } else {
    const dirNote = dbDirMode === null ? "dir missing" : `dir ${sessionDbDir} mode ${dbDirMode.toString(8)}`
    // SQLite writes the same keys into its -wal and -shm siblings, so those
    // have to be private too.
    const siblings = [sessionDb + "-wal", sessionDb + "-shm"]
      .map((p) => {
        const m = modeOf(p)
        if (m === null) return null
        if ((m & 0o077) === 0) return null
        return `${p} mode ${m.toString(8)}`
      })
      .filter((s): s is string => s !== null)
    const detail =
      `${sessionDb} present, mode ${(dbMode ?? 0).toString(8)}` +
      (dbWide ? " (group/other accessible)" : "") +
      `; ${dirNote}` +
      (dbDirWide ? " (group/other accessible)" : "") +
      (siblings.length > 0 ? `; ${siblings.join("; ")}` : "")
    if (dbWide || dbDirWide || siblings.length > 0) {
      push(
        "session_db",
        "warn",
        `${detail}. The sidecar tightens these modes when it opens the store. Next: ${NEXT_SIDECAR_RESTART}`,
      )
    } else {
      push("session_db", "pass", detail)
    }
  }

  // The onboard record: when this install was onboarded, and which identity
  // was pinned. It is a record of a link that happened once, so it never
  // claims that a device is linked right now.
  const ob = loadOnboard(stateDir)
  if (ob) {
    const record =
      `onboarded at ${ob.linkedAt}; identity pinned (${ob.identity.browser} on ${ob.identity.os})`
    push(
      "onboard",
      "pass",
      linked ? record : `${record}; this is the record of the install, not of a live link`,
    )
  } else if (link.kind === "linked") {
    // The device is linked and the link does not depend on the record, so
    // there is nothing to repair here. Pairing again would replace a working
    // device, so no pair command is named here.
    push("onboard", "pass", `no onboard.json; the device is linked, and the link does not depend on the record`)
  } else {
    push("onboard", "warn", `no onboard.json. Next: \`${link.repair}\``)
  }

  // device state: the live link state decides it, not the record above.
  const dc = deviceCheck({
    link,
    hubReachable: facts.hub_reachable,
    connected,
    recordPath: ob ? onboardPath(stateDir) : null,
  })
  push(dc.name, dc.status, dc.detail)

  // warmup: the window counts from the link, so it only means something
  // while a device is linked. A warmup that counts from an onboard.json for a
  // device that is not linked is the same lie the device line just stopped
  // telling.
  const warm = linked
    ? warmupStatus(stateDir, now())
    : { linkedAt: null, daysSince: null, sendAllowed: true, reason: "no linked device; the warmup starts with the next link" }
  push(
    "warmup",
    linked ? (warm.sendAllowed ? "pass" : "warn") : "pass",
    linked
      ? warm.sendAllowed
        ? warm.reason
        : `${warm.reason}; sending stays blocked until the warmup ends. ${WARMUP_WHY} Next: \`wa status\` shows when sending unlocks`
      : warm.reason,
  )

  // versions
  const version = opts.version ?? waVersion()
  push("versions", "pass", `wa=${version} node=${process.version}`)

  // audit log size
  const auditMode = modeOf(auditPath)
  if (auditMode === null) {
    push("audit_log", "warn", `${auditPath} does not exist yet. Next: ${NEXT_DAEMON_START}`)
  } else {
    const size = statSync(auditPath).size
    push(
      "audit_log",
      size > AUDIT_WARN_BYTES ? "warn" : "pass",
      `${auditPath} ${size} bytes${size > AUDIT_WARN_BYTES ? " (over 20MB)" : ""}` +
        (size > AUDIT_WARN_BYTES ? `. Next: rotate the log (mv ${auditPath} ${auditPath}.1)` : ""),
    )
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