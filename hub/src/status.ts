// The device-repair contract, shared by the CLI, the MCP server and the
// doctor so all three say the same thing.
//
// The link state itself lives in hub/src/linkstate.ts: one decision, shared
// by every surface, so the doctor, the health hint that `wa status` prints,
// the `action` of the status reply and the refusal inside the pair flow
// cannot drift apart.
//
// WhatsApp can log a linked device out on its own. wa never re-pairs on its
// own: a human has to unlink the device on the phone and run the pair
// command again. Any surface that reports the device state has to say that,
// because an agent reading `connected: false` would otherwise assume a
// transient glitch and wait for a re-pair that will never happen.
//
// The same contract covers the sidecar: "not connected" has three different
// causes, and each one has its own repair.

import {
  FIRST_LINK_ACTION,
  LINK_STATE_KINDS,
  LOGGED_OUT_MESSAGE,
  RELINK_ACTION,
  isLinkStateKind,
  linkStateFromFacts,
  linkStateOfKind,
  repairSentence,
  type LinkStateKind,
} from "./linkstate.ts"

/**
 * What the user has to do when the link of a device that was linked once is
 * gone. The command is `wa pair --force`: plain `wa pair` refuses to
 * replace a device that was linked.
 */
export const LOGGED_OUT_ACTION = RELINK_ACTION

/** The plain sentence every surface prints when the device was logged out. */
export { LOGGED_OUT_MESSAGE }

/**
 * The state of the WhatsApp sidecar.
 *
 * - `connected`: the sidecar answered and WhatsApp is linked right now.
 * - `up`: the sidecar answered but WhatsApp is not connected.
 * - `unreachable`: no socket file, or nothing answers on it.
 */
export type SidecarState = "connected" | "up" | "unreachable" | "unknown"

/** Why the sidecar is not connected, when it is not. */
export const SIDECAR_UNREACHABLE_REASON =
  "the sidecar did not answer on its published endpoint"

/** Why the sidecar is up but WhatsApp is not. */
export const SIDECAR_UP_REASON = "the sidecar is up but WhatsApp is not connected"

/** Why the sidecar is up and no device is linked. */
export const SIDECAR_NOT_PAIRED_REASON = "the sidecar is up but no device is linked yet"

/** The command that repairs a sidecar that does not answer. */
export const SIDECAR_RESTART_ACTION = "run `wa sidecar restart`"

/** The command that links a device that was never paired. */
export const PAIR_ACTION = FIRST_LINK_ACTION

/**
 * The raw status record the daemon returns.
 *
 * The daemon sends JSON, so every field arrives untyped. The fields are
 * declared with the type they really have, and the callers narrow them with
 * a check before reading them, so the compiler can keep the comparisons
 * static.
 */
export interface RawStatus {
  connected?: boolean
  send_allowed?: boolean
  profile?: string
  logged_out?: boolean
  /** The sidecar state, as the daemon saw it. */
  sidecar?: string
  /** A short cause, when the stack is not connected. */
  reason?: string
  /** True when the session store holds a linked device. */
  paired?: boolean
  /** The link state, when the hub knows it. */
  link_state?: string
  /** What repairs the state, when the hub says. */
  action?: string
}

/** Reads a raw status record out of an untyped JSON value. */
export function readRawStatus(value: unknown): RawStatus {
  if (value === null || typeof value !== "object") return {}
  const raw = value as {
    connected?: unknown
    send_allowed?: unknown
    profile?: unknown
    logged_out?: unknown
    sidecar?: unknown
    reason?: unknown
    paired?: unknown
    link_state?: unknown
    action?: unknown
  }
  const out: RawStatus = {}
  if (typeof raw.connected === "boolean") out.connected = raw.connected
  if (typeof raw.send_allowed === "boolean") out.send_allowed = raw.send_allowed
  if (typeof raw.profile === "string") out.profile = raw.profile
  if (typeof raw.logged_out === "boolean") out.logged_out = raw.logged_out
  if (typeof raw.sidecar === "string") out.sidecar = raw.sidecar
  if (typeof raw.reason === "string") out.reason = raw.reason
  if (typeof raw.paired === "boolean") out.paired = raw.paired
  if (typeof raw.link_state === "string") out.link_state = raw.link_state
  if (typeof raw.action === "string") out.action = raw.action
  return out
}

/** The sidecar state of a raw status record. */
export function sidecarState(raw: RawStatus): SidecarState {
  const s = raw.sidecar
  if (s === "connected" || s === "up" || s === "unreachable") return s
  if (raw.connected === true) return "connected"
  return "unknown"
}

/** The link state a raw status record carries, when it carries one. */
export function linkStateKind(raw: RawStatus): LinkStateKind | null {
  return isLinkStateKind(raw.link_state) ? raw.link_state : null
}

/**
 * The shaped status a client sees.
 *
 * The keys are known, so the shape is a type and not an open record: the
 * native build keeps the key set static.
 */
export type ShapedStatus = {
  connected: boolean
  send_allowed: boolean
  profile: string
  loggedOut: boolean
  sidecar: SidecarState
  /** True when the session store holds a linked device, undefined when it does not. */
  paired: boolean | undefined
  /** The link state, when the hub knows it. */
  link_state: LinkStateKind | undefined
  /** Why the stack is not connected, when it is not. */
  reason: string | undefined
  /** The command that repairs it, when there is one. */
  action: string | undefined
}

/**
 * Build a shaped status.
 *
 * Every key is created in one literal, in one order, with `undefined` for
 * the ones that have no value: a key that is added later depends on the path
 * the program took, and the native build lists the keys in a different
 * order than Node does. A key with no value is dropped by JSON, so the
 * record says the same thing either way.
 */
function shapedStatus(
  connected: boolean,
  sendAllowed: boolean,
  profile: string,
  loggedOut: boolean,
  sidecar: SidecarState,
  paired: boolean | undefined,
  linkState: LinkStateKind | undefined,
  reason: string | undefined,
  action: string | undefined,
): ShapedStatus {
  return {
    connected,
    send_allowed: sendAllowed,
    profile,
    loggedOut,
    sidecar,
    paired,
    link_state: linkState,
    reason,
    action,
  }
}

/**
 * Shape a raw daemon status record for humans and agents.
 *
 * The keys that already existed (`connected`, `send_allowed`, `profile`)
 * keep their names and meaning. `loggedOut` is the new one, and `action`
 * appears only when the device was logged out, because it is the action the
 * user has to take.
 *
 * `sidecar` says which of the three states the stack is in, and `reason` and
 * `action` say what to do about it, so no surface can report a flat
 * `connected=false` with no cause.
 *
 * The action comes from the link state, so this surface names the same
 * command the doctor names. A hub that sends its own `action` (the current
 * one does) wins: it knows the pairing record, this function does not.
 */
export function shapeStatus(raw: RawStatus): ShapedStatus {
  const loggedOut = raw.logged_out === true
  const state = sidecarState(raw)
  const kind = linkStateKind(raw)
  const paired = raw.paired === undefined ? null : raw.paired
  // The hub's own link state wins: it knows the pairing record, and it is
  // the decision every surface shares. Without it, the logged_out flag is
  // all there is, and it means what it always meant against a hub that
  // predates the link state: WhatsApp dropped the link.
  const link =
    kind !== null ? linkStateOfKind(kind, { paired }) : linkStateFromFacts({ paired, loggedOut })
  const pairedFlag = raw.paired === true ? true : undefined
  const linkFlag = kind !== null ? kind : undefined
  const connected = raw.connected === true
  const sendAllowed = raw.send_allowed === true
  const profile = raw.profile ?? ""
  if (loggedOut) {
    return shapedStatus(
      connected,
      sendAllowed,
      profile,
      true,
      // The sidecar answered to report the logout, so it is up.
      state === "unknown" ? "up" : state,
      pairedFlag,
      linkFlag,
      undefined,
      typeof raw.action === "string" && raw.action !== "" ? raw.action : repairSentence(link),
    )
  }
  if (state === "unreachable") {
    return shapedStatus(
      connected,
      sendAllowed,
      profile,
      false,
      state,
      pairedFlag,
      linkFlag,
      typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : SIDECAR_UNREACHABLE_REASON,
      SIDECAR_RESTART_ACTION,
    )
  }
  if (state === "up") {
    // The sidecar answers but WhatsApp is not linked. A device that was
    // never paired needs a pairing, not a restart; a paired device with a
    // dead link needs the sidecar to come back.
    if (raw.paired === false) {
      return shapedStatus(
        connected,
        sendAllowed,
        profile,
        false,
        state,
        pairedFlag,
        linkFlag,
        typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : SIDECAR_NOT_PAIRED_REASON,
        typeof raw.action === "string" && raw.action !== "" ? raw.action : repairSentence(link),
      )
    }
    return shapedStatus(
      connected,
      sendAllowed,
      profile,
      false,
      state,
      pairedFlag,
      linkFlag,
      typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : SIDECAR_UP_REASON,
      SIDECAR_RESTART_ACTION,
    )
  }
  return shapedStatus(
    connected,
    sendAllowed,
    profile,
    false,
    state,
    pairedFlag,
    linkFlag,
    typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : undefined,
    undefined,
  )
}

/** The link states, re-exported for the surfaces that name them. */
export { LINK_STATE_KINDS }
