// The device-repair contract, shared by the CLI, the MCP server and the
// doctor so all three say the same thing.
//
// WhatsApp can log a linked device out on its own. wa never re-pairs on its
// own: a human has to unlink the device on the phone and run `wa pair`
// again. Any surface that reports the device state has to say that, because
// an agent reading `connected: false` would otherwise assume a transient
// glitch and wait for a re-pair that will never happen.

/** What the user has to do, in one short sentence. */
export const LOGGED_OUT_ACTION = "unlink the device on your phone, then run `wa pair` again"

/** The plain sentence every surface prints when the device was logged out. */
export const LOGGED_OUT_MESSAGE =
  `WhatsApp logged this device out. wa never re-pairs on its own: ${LOGGED_OUT_ACTION}.`

/** The raw status record the daemon returns. */
export interface RawStatus {
  connected?: unknown
  send_allowed?: unknown
  profile?: unknown
  logged_out?: unknown
}

/**
 * Shape a raw daemon status record for humans and agents.
 *
 * The keys that already existed (`connected`, `send_allowed`, `profile`)
 * keep their names and meaning. `loggedOut` is the new one, and `action`
 * appears only when the device was logged out, because it is the action the
 * user has to take.
 */
export function shapeStatus(raw: RawStatus): Record<string, unknown> {
  const loggedOut = raw.logged_out === true
  const out: Record<string, unknown> = {
    connected: raw.connected === true,
    send_allowed: raw.send_allowed === true,
    profile: typeof raw.profile === "string" ? raw.profile : "",
    loggedOut,
  }
  if (loggedOut) out.action = LOGGED_OUT_ACTION
  return out
}
