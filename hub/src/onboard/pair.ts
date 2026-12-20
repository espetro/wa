// `wa pair` engine: drives the embedded `wa-sidecar pair` binary through an
// injectable spawn, renders staged progress for link -> code/QR -> connect ->
// history sync, then records onboard.json and backs up session.db.
// Ban-resistance rules baked in: never auto re-pair, refuse when a session
// already exists unless forced, and surface "logged out" loudly.

import { spawn } from "node:child_process"
import { renameSync } from "node:fs"
import { join } from "node:path"
import { WaSidecar } from "../adapters/wa-sidecar.ts"
import { sidecarBinaryPath } from "../sidecar/supervisor.ts"
import { waVersion } from "../version.ts"
import {
  backupSessionDb,
  defaultIdentity,
  loadOnboard,
  onboardPath,
  recordOnboard,
  sessionExists,
  sessionDbPath,
} from "./onboard.ts"
import { PAIR_FORCE_COMMAND, linkState, repairSentence, type LinkFact, type LinkProbe } from "../linkstate.ts"

export type PairMode = "code" | "qr"

export type PairStage = "spawn" | "link" | "code" | "qr" | "connect" | "history" | "done" | "error"

export interface PairEvent {
  stage: PairStage
  code?: string // pair code to type on the phone (stage "code")
  data?: string // QR payload (stage "qr")
  chats?: number // history sync counts (stage "history")
  messages?: number
  message?: string
  loggedOut?: boolean
}

export interface SpawnResult {
  code: number | null
  error?: string
}

export interface SpawnHandle {
  done: Promise<SpawnResult>
  kill: () => void
}

export interface SpawnOptions {
  binary: string
  args: string[]
  onLine: (stream: "out" | "err", line: string) => void
}

/** Injectable process spawner; tests substitute a fake. */
export type PairSpawn = (opts: SpawnOptions) => SpawnHandle

export const nodeSpawn: PairSpawn = ({ binary, args, onLine }) => {
  const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] })
  const attach = (stream: "out" | "err", readable: typeof child.stdout) => {
    if (!readable) return
    let buf = ""
    readable.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString()
      let nl = buf.indexOf("\n")
      while (nl >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.trim()) onLine(stream, line)
        nl = buf.indexOf("\n")
      }
    })
  }
  attach("out", child.stdout)
  attach("err", child.stderr)
  const done = new Promise<SpawnResult>((resolve) => {
    child.on("error", (e) => resolve({ code: null, error: e.message }))
    child.on("close", (code) => resolve({ code }))
  })
  return { done, kill: () => child.kill() }
}

const LOGGED_OUT = /logged out|not logged in|stream errored|401|forbidden|banned|banned/i

/** Parse one stdout/stderr line from a pair binary into zero or more events. */
export function parsePairLine(stream: "out" | "err", line: string): PairEvent[] {
  const text = line.trim()
  if (!text) return []
  // Forward-compatible structured lines: {"stage":"history","chats":12,...}
  if (text.startsWith("{")) {
    try {
      const j = JSON.parse(text) as Record<string, unknown>
      if (typeof j.stage === "string") {
        const ev: PairEvent = { stage: j.stage as PairStage }
        if (typeof j.code === "string") ev.code = j.code
        if (typeof j.data === "string") ev.data = j.data
        if (typeof j.chats === "number") ev.chats = j.chats
        if (typeof j.messages === "number") ev.messages = j.messages
        if (typeof j.message === "string") ev.message = j.message
        if (j.loggedOut === true) ev.loggedOut = true
        return [ev]
      }
    } catch {
      // not JSON; fall through to text patterns
    }
  }
  const events: PairEvent[] = []
  let m = /^pairing code:\s*(\S+)/i.exec(text)
  if (m) {
    events.push({ stage: "code", code: m[1] })
    return events
  }
  m = /^qr(?: code)?:\s*(\S+)/i.exec(text)
  if (m) {
    events.push({ stage: "qr", data: m[1] })
    return events
  }
  if (text === "paired") {
    events.push({ stage: "connect" })
    return events
  }
  m = /history[^\d]*(\d+)[^\d]+(\d+)/i.exec(text)
  if (m && /sync|import|backfill/i.test(text)) {
    events.push({ stage: "history", chats: Number(m[1]), messages: Number(m[2]) })
    return events
  }
  if (/paired|login successful|success/i.test(text)) {
    events.push({ stage: "connect" })
    return events
  }
  if (stream === "err" && /connect|requesting pair|waiting/i.test(text)) {
    events.push({ stage: "link" })
    return events
  }
  if (LOGGED_OUT.test(text)) {
    events.push({ stage: "error", message: text, loggedOut: true })
    return events
  }
  return events
}

export interface SyncSnapshot {
  connected: boolean
  chats: number
  syncing: boolean
}

/** Post-link probe: reports sidecar connection and chat count while history syncs. */
export type SyncProbe = () => Promise<SyncSnapshot | null>

export function sidecarSyncProbe(opts: { socket?: string; timeoutMs?: number; limit?: number } = {}): SyncProbe {
  return async () => {
    const sc = new WaSidecar({ path: opts.socket, timeoutMs: opts.timeoutMs ?? 2_000 })
    try {
      const st = await sc.status()
      if (!st.connected) return { connected: false, chats: 0, syncing: false }
      const chats = await sc.chats({ limit: opts.limit ?? 500 })
      return { connected: true, chats: chats.length, syncing: true }
    } catch {
      return null
    } finally {
      await sc.close()
    }
  }
}

export interface PairRunOptions {
  mode?: PairMode
  phone?: string
  force?: boolean
  stateDir: string
  spawn?: PairSpawn
  binary?: string
  probe?: SyncProbe | null
  probeTimeoutMs?: number
  emit?: (ev: PairEvent) => void
  now?: () => number
  version?: string
  sessionDb?: string // override for sessionExists/backup; default sessionDbPath()
  /**
   * Verifies that the session store holds a linked device. The pair process
   * exiting with 0 is not proof: the link is the artifact that matters.
   */
  linkCheck?: LinkChecker | null
  /**
   * The live link fact: does the session store hold a linked device right
   * now? Null when nothing answered, so the flow falls back to the
   * onboarding record.
   */
  linkProbe?: LinkProbe | null
  /**
   * Runs after the link check passes and before the history probe.
   *
   * A sidecar that was already running opened the session store before the
   * pairing wrote the device into it, so it holds no linked device in
   * memory and never connects. The hook is where the caller restarts it:
   * the history probe then reads the new sidecar, which is the one that
   * can actually sync.
   */
  afterLink?: () => Promise<void>
}

/**
 * The live link fact, and where it came from.
 *
 * `hub` means the hub's status reply answered, `sidecar` means the sidecar's
 * own answer was the fallback, `none` means nothing answered and the
 * onboarding record is the only evidence there is.
 */
export interface PairRunResult {
  ok: boolean
  message: string
  loggedOut?: boolean
  backupPath?: string | null
  /** The store file that was moved aside, when one was there. */
  replacedPath?: string | null
  /** The backup copy of the store file that was moved aside. */
  replacedBackupPath?: string | null
}

/** The result of a link check. */
export interface LinkCheckResult {
  linked: boolean
  detail: string
}

/** Checks the session store for a linked device. */
export type LinkChecker = () => Promise<LinkCheckResult>

/**
 * Ask the sidecar binary whether the session store holds a linked device.
 *
 * The sidecar reads the same store the pair process wrote, so this is the
 * artifact check: it does not trust the exit code of the pair process.
 */
export function sidecarLinkCheck(binary: string, sessionDb: string): LinkChecker {
  return () =>
    new Promise<LinkCheckResult>((resolve) => {
      const child = spawn(binary, ["linked", "--session-db", sessionDb], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      let out = ""
      child.stdout?.on("data", (d: Buffer | string) => {
        out += d.toString()
      })
      child.stderr?.on("data", (d: Buffer | string) => {
        out += d.toString()
      })
      child.on("error", (e) => resolve({ linked: false, detail: e.message }))
      child.on("close", (code) => {
        resolve({ linked: code === 0, detail: out.trim() })
      })
    })
}

async function pairBinary(env: Record<string, string | undefined>): Promise<string> {
  return env.WA_SIDECAR_BIN || sidecarBinaryPath()
}

function pairArgs(mode: PairMode, phone: string | undefined, sessionDb?: string): string[] {
  const args = ["pair"]
  if (sessionDb) args.push("--session-db", sessionDb)
  if (mode === "qr") args.push("--qr")
  if (phone) args.push("--phone", phone)
  return args
}

const PROBE_INTERVAL_MS = 1_000
const PROBE_STABLE_POLLS = 3

async function pollHistory(
  probe: SyncProbe,
  emit: (ev: PairEvent) => void,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastChats = -1
  let stable = 0
  while (Date.now() < deadline) {
    const snap = await probe()
    if (!snap) return // sidecar not reachable: nothing to report
    if (!snap.connected) {
      emit({ stage: "history", chats: 0, messages: 0 })
      return
    }
    emit({ stage: "history", chats: snap.chats })
    if (snap.chats === lastChats) {
      stable += 1
      if (stable >= PROBE_STABLE_POLLS && !snap.syncing) return
      if (stable >= PROBE_STABLE_POLLS * 4) return // give up waiting for stability
    } else {
      stable = 0
      lastChats = snap.chats
    }
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS))
  }
}

/**
 * Run the pair wizard. Returns a result; never throws for expected failures.
 *
 * The refusal follows the evidence, not the presence of a store file: `wa
 * pair` refuses to replace a device that was linked (the onboarding record
 * is there, or the live fact says a device is linked). A store file that
 * exists but holds no device is not evidence of anything, so a fresh
 * install pairs with plain `wa pair`.
 *
 * Order: refuse a linked device -> move the old store aside -> spawn pair
 * binary -> staged progress -> onboard.json (identity pinned) -> session.db
 * backup -> optional history probe.
 */
export async function runPair(opts: PairRunOptions): Promise<PairRunResult> {
  const baseEmit = opts.emit ?? (() => {})
  let sawLoggedOut = false
  let lastError: string | undefined
  const emit = (ev: PairEvent) => {
    if (ev.loggedOut) sawLoggedOut = true
    if (ev.stage === "error" && ev.message) lastError = ev.message
    baseEmit(ev)
  }
  const mode: PairMode = opts.mode ?? "code"
  const stateDir = opts.stateDir
  const sessionDb = opts.sessionDb ?? sessionDbPath()
  const hasSession = sessionExists(sessionDb)
  const onboarded = loadOnboard(stateDir) !== null

  // The live fact: is a device linked right now? The store file is not the
  // fact: every sidecar start creates it, so on a fresh install it is there
  // and holds no device. When nothing answers, the onboarding record is the
  // only evidence there is.
  let fact: LinkFact = { paired: null, source: "none" }
  if (opts.linkProbe) {
    try {
      fact = await opts.linkProbe()
    } catch {
      fact = { paired: null, source: "none" }
    }
  }
  // A device was linked once when the onboarding record is there, or when
  // the live fact says a device is linked right now. A store file that
  // exists but holds no device is not evidence of anything.
  const wasLinked = onboarded || fact.paired === true
  if (wasLinked && !opts.force) {
    const what =
      fact.paired === true
        ? "a device is linked right now"
        : `this install was linked once (${onboardPath(stateDir)} exists)`
    return {
      ok: false,
      message:
        `run \`wa doctor\` first: it says whether the device is still linked. ${what}; ` +
        `wa never re-pairs on its own. Next: \`${PAIR_FORCE_COMMAND}\``,
    }
  }

  // Preserve the previous session before moving it aside so whatsmeow starts
  // from a clean store. If pairing fails before writing a new session, put the
  // old session back so --force never strands the user without a session.
  const replacedDb = `${sessionDb}.replaced-${Date.now()}`
  let movedAside = false
  let replacedBackup: string | null = null
  if (hasSession) {
    replacedBackup = backupSessionDb(stateDir, sessionDb)
    try {
      renameSync(sessionDb, replacedDb)
      movedAside = true
    } catch (e) {
      if (wasLinked || opts.force) {
        return {
          ok: false,
          message: `could not move the existing session aside for re-pairing: ${e instanceof Error ? e.message : String(e)}`,
        }
      }
      // Nothing was ever linked here, so the store holds no device and
      // leaving it in place cannot replace one. The pair writes into it and
      // the old copy is in the backups dir.
    }
  }
  // An injected spawner is a test fake: do not extract the embedded payload
  // into the host's default state dir just to label the spawn event.
  const binary =
    opts.binary ??
    (opts.spawn && !process.env.WA_SIDECAR_BIN ? "wa-sidecar (fake spawn)" : await pairBinary(process.env))
  const spawnFn = opts.spawn ?? nodeSpawn
  const args = pairArgs(mode, opts.phone, sessionDb)

  emit({ stage: "spawn", message: `${binary} ${args.join(" ")}` })
  const handle = spawnFn({
    binary,
    args,
    onLine: (stream, line) => {
      for (const ev of parsePairLine(stream, line)) emit(ev)
    },
  })

  const result = await handle.done
  if (result.code !== 0) {
    if (movedAside && !sessionExists(sessionDb)) {
      try {
        renameSync(replacedDb, sessionDb)
      } catch {}
    }
    const tail = result.error ?? lastError
    // The repair is the shared one: the same command the doctor and the
    // status name, so a failed pairing points at a command that runs.
    const repair = repairSentence(
      linkState({ paired: fact.paired, loggedOut: sawLoggedOut, record: onboarded }),
    )
    return {
      ok: false,
      loggedOut: sawLoggedOut ? true : undefined,
      message: sawLoggedOut
        ? `WhatsApp reported the session as logged out${tail ? `: ${tail}` : ""}. ${repair}; wa will not retry automatically.`
        : `pairing failed${tail ? `: ${tail}` : ""}.`,
    }
  }

  emit({ stage: "connect" })
  const identity = defaultIdentity()
  const version = opts.version ?? waVersion()
  recordOnboard(stateDir, identity, version, opts.now ? new Date(opts.now()) : new Date())
  const backupPath = backupSessionDb(stateDir, sessionDb)

  // The exit code of the pair process is not the link: check the artifact.
  // A fake spawner in a test models the whole flow, so it needs no check.
  const linkCheck =
    opts.linkCheck !== undefined
      ? opts.linkCheck
      : opts.spawn
        ? null
        : sidecarLinkCheck(binary, sessionDb)
  if (linkCheck) {
    const res = await linkCheck()
    if (!res.linked) {
      return {
        ok: false,
        message: `pairing finished but the session store holds no linked device (${res.detail || "the sidecar reports no device"}); run \`wa doctor\` to see what the sidecar says`,
      }
    }
  }

  // The pair is verified: the store holds a device. A sidecar that was
  // already running still holds the old store in memory, so the caller
  // gets the chance to bring it back on the new one before the history
  // probe asks it for chats.
  if (opts.afterLink) {
    try {
      await opts.afterLink()
    } catch {
      // The link is on disk either way; a failed restart is the doctor's
      // problem, not the pair's.
    }
  }

  if (opts.probe) {
    await pollHistory(opts.probe, emit, opts.probeTimeoutMs ?? 60_000)
  }
  emit({ stage: "done" })
  return {
    ok: true,
    message: "paired",
    backupPath,
    // The store file that was there before is backed up and moved aside, the
    // way --force does it. The caller says so, so the owner knows the old
    // store is safe.
    replacedPath: movedAside ? replacedDb : null,
    replacedBackupPath: movedAside ? replacedBackup : null,
  }
}
