// The sidecar's published endpoint.
//
// The sidecar serves a loopback TCP endpoint on every platform, the same way
// the hub does: it binds 127.0.0.1 on a free port and publishes the host,
// the port and a transport token in an endpoint file. A TCP port has no 0600
// mode, so the token is the access control.

import { sidecarAddrPath as sidecarAddrPathFor, pathContext, type PathContext } from "../cli/paths.ts"
import { probeEndpoint, readEndpointFile, type EndpointState, type HubAddr } from "../hubaddr.ts"

/** A published sidecar endpoint. The shape is the hub's endpoint file shape. */
export type SidecarAddr = HubAddr

/** What a client can observe about the sidecar's endpoint. */
export type SidecarEndpointState = EndpointState

/** The endpoint file path: `$WA_SIDECAR_ADDR`, else `<stateDir>/sidecar.addr`. */
export function sidecarAddrPath(ctx: PathContext = pathContext()): string {
  return sidecarAddrPathFor(ctx)
}

/** Read the endpoint file; null when there is none or it is unusable. */
export function readSidecarAddr(path: string = sidecarAddrPath()): SidecarAddr | null {
  const state = readEndpointFile(path)
  return state.kind === "published" ? state.addr : null
}

/**
 * Look at the sidecar's published endpoint and say what a client finds there.
 *
 * The states are the hub's: no endpoint file, an endpoint file that names a
 * port where nothing answers, an endpoint that refuses the token, and an
 * endpoint that answers.
 */
export function probeSidecarEndpoint(
  path: string = sidecarAddrPath(),
  opts: { timeoutMs?: number } = {},
): Promise<SidecarEndpointState> {
  return probeEndpoint(path, opts)
}
