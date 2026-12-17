// The hub endpoint file.
//
// The compiled runtime has no unix socket and no named pipe on Windows, so
// the daemon publishes a loopback TCP endpoint in an address file instead.
// The file holds the port and the bearer token that guards it: a Windows
// socket has no 0600 mode, so the token plus the per-user state directory is
// the access control.

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { timingSafeEqual } from "node:crypto"
import { joinFor, pathContext, stateDir, type PathContext } from "./cli/paths.ts"
import { chmodSecure } from "./platform.ts"

/** A published hub endpoint. */
export interface HubAddr {
  host: string
  port: number
  token: string
}

/** The address file path: `$WA_HUB_ADDR`, else `<stateDir>/hub.addr`. */
export function hubAddrPath(ctx: PathContext = pathContext()): string {
  const override = ctx.env.WA_HUB_ADDR
  if (override) return override
  return joinFor(ctx, stateDir(ctx), "hub.addr")
}

/** Parse an address file; null when it is missing or unusable. */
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

/** Read the address file; null when there is none or it is unusable. */
export function readHubAddr(path: string = hubAddrPath()): HubAddr | null {
  try {
    return parseHubAddr(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}

/** Publish the endpoint, atomically enough for a concurrent reader. */
export function writeHubAddr(path: string, addr: HubAddr): void {
  const body = `host=${addr.host}\nport=${addr.port}\ntoken=${addr.token}\n`
  const tmp = `${path}.tmp`
  // The mode is a POSIX one; on Windows the per-user state directory ACL is
  // what keeps the token private.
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
