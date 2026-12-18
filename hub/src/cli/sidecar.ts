// `wa sidecar status|start|stop` and sidecar supervision for the hub daemon.
//
// The hub only ever talks to a sidecar on wa's own socket
// (`WA_SIDECAR_SOCKET` or `$XDG_RUNTIME_DIR/wa/sidecar.sock`). If a socket is
// already answering, the hub attaches to it and never kills or replaces it.
//
// On Windows the sidecar has no unix socket: it serves a loopback TCP
// endpoint and publishes the port and a transport token in an address file
// under the state dir. The hub attaches to that endpoint the same way.

import { connect } from "node:net"
import { closeSync, openSync } from "node:fs"
import { join } from "node:path"
import { sidecarSocketPath, stateDir } from "./paths.ts"
import { isWindows, mkdirSecure } from "../platform.ts"
import { spawnSidecar, type SidecarHandle } from "../sidecar/supervisor.ts"
import { readSidecarAddr, sidecarAddrPath } from "../sidecar/addr.ts"
import { WaSidecar } from "../adapters/wa-sidecar.ts"

/** True when a sidecar accepts connections on `path`. */
export function probeSidecar(path: string = sidecarSocketPath(), timeoutMs = 400): Promise<boolean> {
  if (isWindows()) {
    // Windows: the sidecar serves a loopback TCP endpoint. The handshake
    // proves the endpoint is the sidecar and not something else.
    return probeSidecarEndpoint(timeoutMs)
  }
  return new Promise((resolve) => {
    const s = connect({ path })
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      s.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    s.once("connect", () => finish(true))
    s.once("error", () => finish(false))
  })
}

/** True when the published sidecar endpoint answers with its status. */
export function probeSidecarEndpoint(timeoutMs = 1500): Promise<boolean> {
  const addr = readSidecarAddr()
  if (!addr) return Promise.resolve(false)
  const sc = new WaSidecar({
    endpoint: { kind: "tcp", host: addr.host, port: addr.port, token: addr.token },
    timeoutMs,
  })
  return sc
    .status()
    .then(() => true)
    .catch(() => false)
    .finally(() => sc.close())
}

/**
 * Ensures a sidecar is reachable. If one is already listening, returns null
 * (the caller must not stop it). Otherwise spawns the embedded sidecar and
 * waits up to `waitMs` for its socket.
 */
export async function ensureSidecar(waitMs = 0): Promise<SidecarHandle | null> {
  // Windows is slower here: the sidecar is extracted from the payload and
  // opens its session database before it publishes the endpoint.
  const limit = waitMs > 0 ? waitMs : isWindows() ? 30_000 : 4000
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
  const windows = isWindows()
  const sock = windows ? sidecarAddrPath() : sidecarSocketPath()
  switch (sub) {
    case "status": {
      const up = await probeSidecar(sock)
      if (!up) {
        process.stdout.write(`sidecar stopped socket=${sock}\n`)
        return 3
      }
      const sc = new WaSidecar({ timeoutMs: 2000 })
      try {
        const st = await sc.status()
        process.stdout.write(`sidecar running socket=${sock} connected=${st.connected} send_allowed=${st.capabilities.send}\n`)
        return 0
      } catch (e) {
        process.stdout.write(`sidecar socket busy socket=${sock} error=${e instanceof Error ? e.message : String(e)}\n`)
        return 0
      } finally {
        await sc.close()
      }
    }
    case "start": {
      const handle = await ensureSidecar()
      if (handle === null) {
        process.stdout.write(`sidecar already running socket=${sock}\n`)
        return 0
      }
      // Detach from this CLI's event loop: the daemon owns the sidecar's
      // lifetime when it spawns one, while `wa sidecar start` leaves it up.
      handle.child.unref()
      process.stdout.write(`sidecar started pid=${handle.child.pid} socket=${sock}\n`)
      return 0
    }
    case "stop": {
      // Refuse to kill an external process: only `wa daemon stop` stops a
      // sidecar the hub spawned.
      if (await probeSidecar(sock)) {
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
