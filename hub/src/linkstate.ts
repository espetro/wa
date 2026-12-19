// One link state, shared by every surface.
//
// The doctor, the health hint that `wa status` prints, the `action` of the
// status reply and the refusal inside the pair flow all have to answer the
// same two questions about the device: what is the link state, and which
// command repairs it. When each surface decides on its own they drift: one
// claims that WhatsApp logged a device out on an install where no device was
// ever linked, and another names `wa pair` on a box where `wa pair` is
// refused.
//
// The evidence:
// - the live fact: `paired` (the session store holds a linked device) and
//   `loggedOut` (WhatsApp dropped the link). The hub's status reply carries
//   them; the sidecar's own answer is the fallback when the hub is not
//   reachable.
// - the history: the onboarding record (onboard.json). It is the only thing
//   that says a device was linked once.
// - the session store file: it is created by every sidecar start, so its
//   presence says nothing about a device. A store file with no device in it
//   is not evidence of anything.
//
// Four states, from those facts:
// - `linked`: a device is linked right now.
// - `was_linked`: a device was linked once and is not linked now; the link is
//   gone.
// - `never_linked`: no device was ever linked on this install.
// - `unknown`: nothing could be reached, so nothing is known.
//
// The repair command follows from the same facts: `wa pair --force` when a
// device was linked once (the record is there, or the live fact says a device
// is linked), plain `wa pair` otherwise. It is one function, so the doctor
// and the status cannot name different commands.

/** The four link states. */
export type LinkStateKind = "linked" | "was_linked" | "never_linked" | "unknown"

/** Every link state, in the order the docs list them. */
export const LINK_STATE_KINDS: readonly LinkStateKind[] = ["linked", "was_linked", "never_linked", "unknown"]

/** The command that links a device on an install that never had one. */
export const PAIR_COMMAND = "wa pair"

/** The command that replaces a device that was linked once. */
export const PAIR_FORCE_COMMAND = "wa pair --force"

/**
 * The repair of a link that is gone: the phone still lists the device, so it
 * has to be unlinked there before wa can link again.
 */
export const RELINK_ACTION = `unlink the device on your phone, then run \`${PAIR_FORCE_COMMAND}\` again`

/** The repair of an install that never had a device: there is nothing to unlink. */
export const FIRST_LINK_ACTION = `run \`${PAIR_COMMAND}\``

/** The sentence a surface prints when WhatsApp logged the device out. */
export const LOGGED_OUT_MESSAGE = `WhatsApp logged this device out. wa never re-pairs on its own: ${RELINK_ACTION}.`

/**
 * The hint for a hub that reports a logout but sends no link state.
 *
 * Without the link state nothing is known about the device but the logout,
 * so the wording stays the one that was always true for that report: a
 * device was there and WhatsApp dropped it.
 */
export const GENERIC_LOGGED_OUT_HINT = `No linked WhatsApp session. wa never re-pairs on its own: ${RELINK_ACTION}.`

/**
 * The live link fact, and where it came from.
 *
 * `hub` means the hub's status reply answered, `sidecar` means the sidecar's
 * own answer was the fallback, and `none` means nothing answered: the
 * onboarding record is then the only evidence there is.
 */
export interface LinkFact {
  /** True when a device is linked right now; null when nothing answered. */
  paired: boolean | null
  /** Where the fact came from. */
  source: "hub" | "sidecar" | "none"
}

/** Reads the live link fact. */
export type LinkProbe = () => Promise<LinkFact>

/** The evidence the link state is decided from. */
export interface LinkEvidence {  /**
   * The live fact: the session store holds a linked device. `null` when
   * nothing answered, so the state is unknown rather than guessed.
   */
  paired: boolean | null
  /**
   * The live fact: WhatsApp logged this device out. False when nothing says
   * so.
   */
  loggedOut: boolean
  /**
   * History: the onboarding record is there, so a device was linked once.
   */
  record: boolean
}

/** The link state, and everything a surface needs to say about it. */
export interface LinkState {
  /** The state itself. */
  kind: LinkStateKind
  /** The live fact, or null when nothing answered. */
  paired: boolean | null
  /** WhatsApp logged this device out. */
  loggedOut: boolean
  /**
   * A device was linked once on this install: the record is there, or the
   * live fact says a device is linked.
   */
  wasLinked: boolean
  /**
   * The command that (re)links this install. `wa pair --force` when a device
   * was linked once, plain `wa pair` otherwise.
   */
  repair: string
}

/**
 * The link state, from the evidence.
 *
 * The live fact decides what is true now; the record decides what was true
 * before. The store file is not evidence: it is there on every install that
 * ever started a sidecar.
 */
export function linkState(e: LinkEvidence): LinkState {
  const wasLinked = e.record || e.paired === true || e.loggedOut
  let kind: LinkStateKind
  if (e.loggedOut) {
    // WhatsApp dropped the link: the device was there, so the link is gone.
    kind = "was_linked"
  } else if (e.paired === true) {
    kind = "linked"
  } else if (e.paired === false) {
    // The live fact says no device is linked. The record says whether there
    // was one before.
    kind = e.record ? "was_linked" : "never_linked"
  } else {
    // Nothing answered: the live fact is unknown. The record still says a
    // device was linked once, so the repair is still `--force`.
    kind = "unknown"
  }
  return {
    kind,
    paired: e.paired,
    loggedOut: e.loggedOut,
    wasLinked,
    repair: wasLinked ? PAIR_FORCE_COMMAND : PAIR_COMMAND,
  }
}

/** The link state, from the facts a status reply carries. */
export function linkStateFromFacts(facts: {
  paired?: boolean | null
  loggedOut?: boolean | null
  record?: boolean
}): LinkState {
  return linkState({
    paired: facts.paired === undefined ? null : facts.paired,
    loggedOut: facts.loggedOut === true,
    record: facts.record === true,
  })
}

/**
 * The link state, from a state another surface already decided.
 *
 * The hub decides the link state and puts it in the status reply, so every
 * surface that reads the reply agrees with the hub. The record only decides
 * the repair when the state is unknown: then the hub could not reach the
 * sidecar, and the record is the only evidence there is.
 */
export function linkStateOfKind(
  kind: LinkStateKind,
  facts: { paired?: boolean | null; record?: boolean; loggedOut?: boolean } = {},
): LinkState {
  const wasLinked =
    kind === "linked" || kind === "was_linked" || (kind === "unknown" && facts.record === true)
  return {
    kind,
    paired: facts.paired === undefined ? null : facts.paired,
    loggedOut: facts.loggedOut === true,
    wasLinked,
    repair: wasLinked ? PAIR_FORCE_COMMAND : PAIR_COMMAND,
  }
}

/** True when the state is one of the four. */
export function isLinkStateKind(value: unknown): value is LinkStateKind {
  return typeof value === "string" && (LINK_STATE_KINDS as readonly string[]).includes(value)
}

/**
 * True when there is no linked session: the health state's `logged_out`.
 *
 * The health state keeps its name (`logged_out` is "no linked session: pair
 * first"), so every surface that reports the device has to use this one
 * test. A surface that says `logged_out: false` while the health state says
 * `logged_out` disagrees with the box it is talking about.
 */
export function noLinkedSession(state: LinkState): boolean {
  return state.kind === "was_linked" || state.kind === "never_linked"
}

/**
 * The sentence that names the repair of a link that is gone.
 *
 * A device that was linked once is still on the phone, so it has to be
 * unlinked there before wa can link again. A device that was never linked is
 * not on the phone: telling the owner to unlink it would send them looking
 * for something that is not there.
 */
export function relinkSentence(state: LinkState): string {
  return `unlink the device on your phone, then run \`${state.repair}\` again`
}

/**
 * The sentence that names the repair of an install that has no device.
 *
 * There is nothing to unlink: the phone never had this device.
 */
export function firstLinkSentence(state: LinkState): string {
  return `run \`${state.repair}\``
}

/**
 * The repair of a link state, in the words a WARN or a FAIL ends with.
 *
 * `linked` needs no repair, so it has none.
 */
export function repairSentence(state: LinkState): string {
  switch (state.kind) {
    case "linked":
      return ""
    case "was_linked":
      return relinkSentence(state)
    case "never_linked":
      return firstLinkSentence(state)
    case "unknown":
      return ""
  }
}

/**
 * The hint for a health snapshot that has no linked session.
 *
 * The wording follows the state: no surface may claim that WhatsApp logged a
 * device out when no device was ever linked, and no surface may tell the
 * owner to unlink a device on the phone when there is none.
 */
export function linkHint(state: LinkState): string {
  switch (state.kind) {
    case "linked":
      return "No linked WhatsApp session. The device is linked; nothing to pair."
    case "was_linked":
      return state.loggedOut
        ? `No linked WhatsApp session. WhatsApp logged this device out. wa never re-pairs on its own: ${relinkSentence(state)}.`
        : `No linked WhatsApp session. This device was linked before and the link is gone. wa never re-pairs on its own: ${relinkSentence(state)}.`
    case "never_linked":
      return `No linked WhatsApp session. No device was ever linked on this install: ${firstLinkSentence(state)}.`
    case "unknown":
      return "No linked WhatsApp session could be confirmed: the device state is unknown, so nothing is claimed about it."
  }
}

/**
 * The reason the status reply carries when there is no linked session.
 *
 * It says what is true, and nothing more.
 */
export function linkReason(state: LinkState): string {
  switch (state.kind) {
    case "was_linked":
      return state.loggedOut
        ? "WhatsApp logged this device out"
        : "the device was linked before and the link is gone"
    case "never_linked":
      return "no device is linked yet"
    case "unknown":
      return "the device state is unknown"
    case "linked":
      return ""
  }
}
