// The sidecar's published endpoint.
//
// On Windows the sidecar has no unix socket to serve on: it binds a loopback
// TCP port and publishes the port and a per-session token in an address file,
// the same way the hub publishes its own endpoint. A Windows socket has no
// 0600 mode, so the token plus the per-user state directory is the access
// control.
//
// On macOS and Linux the file is not used at all: the sidecar's unix socket
// keeps its 0600 mode as the access control and needs no token.

import { readFileSync } from "node:fs"
import { joinFor, pathContext, stateDir, type PathContext } from "../cli/paths.ts"
import { parseHubAddr, type HubAddr } from "../hubaddr.ts"

/** A published sidecar endpoint. The shape is the hub's address file shape. */
export type SidecarAddr = HubAddr

/** The address file path: `$WA_SIDECAR_ADDR`, else `<stateDir>/sidecar.addr`. */
export function sidecarAddrPath(ctx: PathContext = pathContext()): string {
  const override = ctx.env.WA_SIDECAR_ADDR
  if (override) return override
  return joinFor(ctx, stateDir(ctx), "sidecar.addr")
}

/** Read the address file; null when there is none or it is unusable. */
export function readSidecarAddr(path: string = sidecarAddrPath()): SidecarAddr | null {
  try {
    // The address file has the same shape as the hub's: host, port, token.
    return parseHubAddr(readFileSync(path, "utf8"))
  } catch {
    return null
  }
}
