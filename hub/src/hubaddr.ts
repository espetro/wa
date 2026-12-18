// The published endpoint file.
//
// Every platform speaks loopback TCP: the daemon binds 127.0.0.1 on a free
// port and publishes the host, the port and a transport token in a file. The
// file is the only source of truth for where the daemon listens.
//
// The token is the access control. A unix socket used to be protected by its
// 0600 mode; a TCP port has no mode, so every connection has to present the
// token before it may speak the protocol.

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { timingSafeEqual } from "node:crypto"
import { connect } from "node:net"
import { chmodSecure, mkdirSecure } from "./platform.ts"
import { hubAddrPath as hubAddrPathFor, pathContext, type PathContext } from "./cli/paths.ts"

/** A published loopback endpoint. */
export interface HubAddr {
  host: string
  port: number
  token: string
}

/** The endpoint file path: `$WA_HUB_ADDR`, else `<stateDir>/hub.addr`. */
export function hubAddrPath(ctx: PathContext = pathContext()): string {
  return hubAddrPathFor(ctx)
}

/** Parse an endpoint file; null when it is missing or unusable. */
export function parseHubAddr(text: string): HubAddr | null {
  let host = "127.0.0.1"
  let port = 0
  let token = ""
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const idx = trimmed.indexOf("=")
    if (idx < 0) continue
    const key = trimmed.slice(0, idx)
    const value = trimmed.slice(idx + 1)
    if (key === "host") host = value
    else if (key === "port") port = Number(value)
    else if (key === "token") token = value
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  if (token.length === 0) return null
  return { host, port, token }
}

/**
 * The state of an endpoint file on disk.
 *
 * `missing` and `unreadable` are told apart on purpose: a file that is gone
 * is a daemon that never started, a file that cannot be read is a permissions
 * or a corruption problem, and both need a different repair.
 */
export type EndpointFileState =
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string }
  | { kind: "published"; addr: HubAddr }

/** Read the endpoint file and tell the three file states apart. */
export function readEndpointFile(path: string): EndpointFileState {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    const code = (e as { code?: string } | undefined)?.code
    if (code === "ENOENT") return { kind: "missing" }
    return { kind: "unreadable", reason: e instanceof Error ? e.message : String(e) }
  }
  const addr = parseHubAddr(text)
  if (!addr) return { kind: "unreadable", reason: "the file does not hold a valid endpoint" }
  return { kind: "published", addr }
}

/** Read the endpoint file; null when there is none or it is unusable. */
export function readHubAddr(path: string = hubAddrPath()): HubAddr | null {
  const state = readEndpointFile(path)
  return state.kind === "published" ? state.addr : null
}

/**
 * Publish the endpoint, atomically enough for a concurrent reader.
 *
 * The file holds the token, so it is 0600 inside a 0700 directory. On Windows
 * there are no POSIX modes: the per-user state directory ACL is what keeps
 * the token private there.
 */
export function writeHubAddr(path: string, addr: HubAddr): void {
  const body = `host=${addr.host}\nport=${addr.port}\ntoken=${addr.token}\n`
  const tmp = `${path}.tmp`
  writeFileSync(tmp, body)
  chmodSecure(tmp, 0o600)
  renameSync(tmp, path)
}

/** Remove a published endpoint; the daemon does this when it stops. */
export function removeHubAddr(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // best effort
  }
}

/**
 * The first line a TCP client sends: the transport token.
 *
 * It is a plain line, not JSON: the daemon reads it before the NDJSON
 * framing starts, and it keeps the accept path free of a parse.
 */
export function hubHandshake(token: string): string {
  return `token ${token}`
}

/** The token in a handshake line, or null when the line is not one. */
export function parseHandshake(line: string): string | null {
  const prefix = "token "
  if (!line.startsWith(prefix)) return null
  const token = line.slice(prefix.length)
  return token.length > 0 ? token : null
}

/** Constant time token comparison. */
export function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/** The answer a server sends when the transport token was accepted. */
export const TRANSPORT_OK = "ok"

/** The answer a server sends when the transport token was refused. */
export const TRANSPORT_DENIED = "denied"

/**
 * What a client can observe about a published endpoint.
 *
 * The names are the contract with the doctor and the CLI:
 *
 * - `missing`: no endpoint file. The daemon never published one.
 * - `unreadable`: the file is there but cannot be used.
 * - `published`: the file names an endpoint and nothing answers on it.
 * - `refused`: something answers, and it does not accept the transport token.
 * - `alive`: the endpoint answers and accepts the token.
 */
export type EndpointStateKind = "missing" | "unreadable" | "published" | "refused" | "alive"

export interface EndpointState {
  kind: EndpointStateKind
  /** The endpoint file the state was read from. */
  path: string
  /** The published endpoint, when the file was readable. */
  addr?: HubAddr
  /** Why the state is what it is. */
  detail?: string
}

export interface ProbeEndpointOptions {
  /** How long to wait for the answer to the handshake. Default 1500. */
  timeoutMs?: number
}

/**
 * Look at a published endpoint and say what a client would find there.
 *
 * The three answers that matter are told apart: no endpoint file at all, an
 * endpoint file that names a port where nothing answers, and an endpoint that
 * answers. A refused token is told apart as well: it means the port belongs
 * to something that is not wa.
 */
export function probeEndpoint(path: string, opts: ProbeEndpointOptions = {}): Promise<EndpointState> {
  const timeoutMs = opts.timeoutMs ?? 1500
  const file = readEndpointFile(path)
  if (file.kind === "missing") return Promise.resolve({ kind: "missing", path })
  if (file.kind === "unreadable") {
    return Promise.resolve({ kind: "unreadable", path, detail: file.reason })
  }
  const addr = file.addr
  return new Promise<EndpointState>((resolve) => {
    let settled = false
    const finish = (state: EndpointState): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {
        // best effort
      }
      resolve(state)
    }
    const sock = connect({ host: addr.host, port: addr.port })
    sock.setEncoding("utf8")
    let buf = ""
    const timer = setTimeout(
      () => finish({ kind: "published", path, addr, detail: "the endpoint accepted the connection but never answered" }),
      timeoutMs,
    )
    sock.once("error", (err: Error) => {
      finish({ kind: "published", path, addr, detail: err.message })
    })
    sock.once("connect", () => {
      sock.write(hubHandshake(addr.token) + "\n")
    })
    sock.on("data", (chunk: string) => {
      buf += chunk
      const idx = buf.indexOf("\n")
      if (idx < 0) return
      const line = buf.slice(0, idx).trim()
      if (line === TRANSPORT_OK) {
        finish({ kind: "alive", path, addr })
        return
      }
      finish({ kind: "refused", path, addr, detail: `the endpoint answered ${JSON.stringify(line)}` })
    })
    sock.once("close", () => {
      finish({ kind: "refused", path, addr, detail: "the endpoint closed the connection" })
    })
  })
}

/** The command that repairs an endpoint state. */
export function endpointRepairCommand(state: EndpointState): string {
  if (state.kind === "missing") return "wa daemon start"
  if (state.kind === "unreadable") return `wa doctor --bundle <dir> (the endpoint file ${state.path} cannot be read)`
  if (state.kind === "published") return "wa daemon stop && wa daemon start"
  if (state.kind === "refused") return "wa daemon stop && wa daemon start"
  return ""
}

/** One line a human can read about an endpoint state. */
export function describeEndpointState(state: EndpointState): string {
  const where = state.addr ? `${state.addr.host}:${state.addr.port}` : state.path
  switch (state.kind) {
    case "missing":
      return `no endpoint published at ${state.path}`
    case "unreadable":
      return `the endpoint file ${state.path} cannot be read: ${state.detail ?? "unknown reason"}`
    case "published":
      return `endpoint published at ${state.path} (${where}), nothing answering`
    case "refused":
      return `endpoint published at ${state.path} (${where}), the transport token was refused: ${state.detail ?? "no detail"}`
    case "alive":
      return `endpoint published at ${state.path} (${where}), answering`
  }
}
