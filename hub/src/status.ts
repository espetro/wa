// The device-repair contract, shared by the CLI, the MCP server and the
// doctor so all three say the same thing.
//
// WhatsApp can log a linked device out on its own. wa never re-pairs on its
// own: a human has to unlink the device on the phone and run `wa pair`
// again. Any surface that reports the device state has to say that, because
// an agent reading `connected: false` would otherwise assume a transient
// glitch and wait for a re-pair that will never happen.
//
// The same contract covers the sidecar: "not connected" has three different
// causes, and each one has its own repair.

/** What the user has to do, in one short sentence. */
export const LOGGED_OUT_ACTION = "unlink the device on your phone, then run `wa pair` again"

/** The plain sentence every surface prints when the device was logged out. */
export const LOGGED_OUT_MESSAGE =
  `WhatsApp logged this device out. wa never re-pairs on its own: ${LOGGED_OUT_ACTION}.`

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
  "the sidecar socket is gone or nothing answers on it"

/** Why the sidecar is up but WhatsApp is not. */
export const SIDECAR_UP_REASON = "the sidecar is up but WhatsApp is not connected"

/** The command that repairs a sidecar that does not answer. */
export const SIDECAR_RESTART_ACTION = "run `wa sidecar restart`"

/** The raw status record the daemon returns. */
export interface RawStatus {
  connected?: unknown
  send_allowed?: unknown
  profile?: unknown
  logged_out?: unknown
  /** The sidecar state, as the daemon saw it. */
  sidecar?: unknown
  /** A short cause, when the stack is not connected. */
  reason?: unknown
  /** True when the session store holds a linked device. */
  paired?: unknown
}

/** The sidecar state of a raw status record. */
export function sidecarState(raw: RawStatus): SidecarState {
  const s = raw.sidecar
  if (s === "connected" || s === "up" || s === "unreachable") return s
  if (raw.connected === true) return "connected"
  return "unknown"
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
 */
export function shapeStatus(raw: RawStatus): Record<string, unknown> {
  const loggedOut = raw.logged_out === true
  const state = sidecarState(raw)
  const out: Record<string, unknown> = {
    connected: raw.connected === true,
    send_allowed: raw.send_allowed === true,
    profile: typeof raw.profile === "string" ? raw.profile : "",
    loggedOut,
    sidecar: state,
  }
  if (raw.paired === true) out.paired = true
  if (loggedOut) {
    out.action = LOGGED_OUT_ACTION
    // The sidecar answered to report the logout, so it is up.
    if (out.sidecar === "unknown") out.sidecar = "up"
    return out
  }
  if (state === "unreachable") {
    out.reason = typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : SIDECAR_UNREACHABLE_REASON
    out.action = SIDECAR_RESTART_ACTION
    return out
  }
  if (state === "up") {
    out.reason = typeof raw.reason === "string" && raw.reason !== "" ? raw.reason : SIDECAR_UP_REASON
    out.action = SIDECAR_RESTART_ACTION
    return out
  }
  if (typeof raw.reason === "string" && raw.reason !== "") out.reason = raw.reason
  return out
}
