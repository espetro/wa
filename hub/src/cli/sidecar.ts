// `wa sidecar status|start|stop` and sidecar supervision for the hub daemon.
//
// The hub only ever talks to a sidecar on wa's own published endpoint
// (`<stateDir>/sidecar.addr`). If that endpoint already answers, the hub
// attaches to it and never kills or replaces it.

import { closeSync, openSync } from "node:fs"
import { join } from "node:path"
import { stateDir } from "./paths.ts"
import { isWindows, mkdirSecure } from "../platform.ts"
import { spawnSidecar, type SidecarHandle } from "../sidecar/supervisor.ts"
import { readSidecarAddr, sidecarAddrPath, type SidecarEndpointState } from "../sidecar/addr.ts"
import { probeEndpoint } from "../hubaddr.ts"
import { WaSidecar } from "../adapters/wa-sidecar.ts"

/**
 * True when the sidecar answers on its published endpoint.
 *
 * The handshake proves the endpoint is the sidecar and not something else.
 */
export async function probeSidecar(timeoutMs = 1500): Promise<boolean> {
  const state = await probeSidecarEndpoint(timeoutMs)
  return state.kind === "alive"
}

/** What a client finds at the sidecar's published endpoint. */
export function probeSidecarEndpoint(timeoutMs = 1500): Promise<SidecarEndpointState> {
  return probeEndpoint(sidecarAddrPath(), { timeoutMs })
}

/**
 * Ensures a sidecar is reachable. If one is already listening, returns null
 * (the caller must not stop it). Otherwise spawns the embedded sidecar and
 * waits up to `waitMs` for its endpoint.
 */
export async function ensureSidecar(waitMs = 0): Promise<SidecarHandle | null> {
  // The sidecar is extracted from the payload and opens its session database
  // before it publishes the endpoint, so the wait is longer than a connect.
  const limit = waitMs > 0 ? waitMs : isWindows() ? 30_000 : 20_000
  if (await probeSidecar()) return null
  mkdirSecure(stateDir())
  const logFd = openSync(join(stateDir(), "sidecar.log"), "a", 0o600)
  let handle: SidecarHandle
  try {
    handle = await spawnSidecar({ logFd })
  } finally {
    closeSync(logFd)
  }
  const deadline = Date.now() + limit
  while (Date.now() < deadline) {
    if (handle.child.exitCode !== null) break
    if (await probeSidecar()) return handle
    await new Promise((r) => setTimeout(r, 100))
  }
  await handle.stop()
  return null
}

export async function runSidecarCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? "status"
  const endpointFile = sidecarAddrPath()
  switch (sub) {
    case "status": {
      const state = await probeSidecarEndpoint()
      if (state.kind !== "alive") {
        const where = state.addr ? `${state.addr.host}:${state.addr.port}` : "-"
        process.stdout.write(
          `sidecar stopped endpoint-file=${endpointFile} ${describeSidecarState(state)}\n`,
        )
        return 3
      }
      const sc = new WaSidecar({ timeoutMs: 2000 })
      try {
        const st = await sc.status()
        const where = state.addr ? `${state.addr.host}:${state.addr.port}` : "-"
        process.stdout.write(
          `sidecar running endpoint=${where} endpoint-file=${endpointFile} connected=${st.connected} send_allowed=${st.capabilities.send}\n`,
        )
        return 0
      } catch (e) {
        process.stdout.write(
          `sidecar endpoint busy endpoint-file=${endpointFile} error=${e instanceof Error ? e.message : String(e)}\n`,
        )
        return 0
      } finally {
        await sc.close()
      }
    }
    case "start": {
      const handle = await ensureSidecar()
      if (handle === null) {
        process.stdout.write(`sidecar already running endpoint-file=${endpointFile}\n`)
        return 0
      }
      // Detach from this CLI's event loop: the daemon owns the sidecar's
      // lifetime when it spawns one, while `wa sidecar start` leaves it up.
      handle.child.unref()
      process.stdout.write(`sidecar started pid=${handle.child.pid} endpoint-file=${endpointFile}\n`)
      return 0
    }
    case "stop": {
      // Refuse to kill an external process: only `wa daemon stop` stops a
      // sidecar the hub spawned.
      if (await probeSidecar()) {
        process.stdout.write("sidecar is managed by the hub; run `wa daemon stop` to stop it\n")
        return 0
      }
      process.stdout.write("sidecar stopped\n")
      return 0
    }
    default:
      process.stderr.write("usage: wa sidecar status|start|stop\n")
      return 1
  }
}

/** One line about the state of the sidecar's endpoint. */
function describeSidecarState(state: SidecarEndpointState): string {
  switch (state.kind) {
    case "missing":
      return "no-endpoint-published"
    case "unreadable":
      return `unreadable=${state.detail ?? "unknown reason"}`
    case "published":
      return "published-nothing-answering"
    case "refused":
      return "transport-token-refused"
    case "alive":
      return "answering"
  }
}
