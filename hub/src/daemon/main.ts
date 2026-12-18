// Entry point: wires the daemon to the loopback TCP endpoint, the
// token/audit state dir, the profiles file and an injected NetworkPort
// factory. WP1's real adapter (hub/src/adapters/wa-sidecar.ts) plugs in via
// `network`.

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { NetworkPort } from "../ports.ts"
import type { RawProfile } from "../profile.ts"
import { WaSidecar } from "../adapters/wa-sidecar.ts"
import { pathContext, profilesPath, sidecarAddrPath, stateDir } from "../cli/paths.ts"
import { hubAddrPath } from "../hubaddr.ts"
import type { Diagnostics } from "../health.ts"
import { Daemon } from "./daemon.ts"
import type { SendPolicy } from "./sendguard.ts"
import { TcpTransport, type Transport } from "./transport.ts"

export function defaultStateDir(env: Record<string, string | undefined> = process.env): string {
  return stateDir(pathContext({ env }))
}

export function defaultProfilesPath(env: Record<string, string | undefined> = process.env): string {
  return profilesPath(pathContext({ env }))
}

/** Profiles live in $XDG_CONFIG_HOME/wa/profiles.json as { name: RawProfile }. */
export function loadProfiles(path: string): Record<string, RawProfile> {
  if (!existsSync(path)) return {}
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, RawProfile>
}

export function sendPolicyFromEnv(env: Record<string, string | undefined> = process.env): Partial<SendPolicy> {
  const quiet = env.WA_QUIET_HOURS
  const quietParts = quiet && quiet.includes("-") ? quiet.split("-", 2) : null
  return {
    ...(env.WA_MIN_INTERVAL_S ? { minIntervalS: Number(env.WA_MIN_INTERVAL_S) } : {}),
    ...(env.WA_JITTER_S ? { jitterS: Number(env.WA_JITTER_S) } : {}),
    ...(env.WA_MAX_PER_MINUTE ? { maxPerMinute: Number(env.WA_MAX_PER_MINUTE) } : {}),
    ...(quietParts ? { quietHours: [Number(quietParts[0]), Number(quietParts[1])] as [number, number] } : {}),
    ...(env.WA_ALLOWLIST_FILE ? { allowlistFile: env.WA_ALLOWLIST_FILE } : {}),
  }
}

export interface MainOptions {
  /** NetworkPort factory; the real whatsmeow adapter plugs in here. */
  network: () => Promise<NetworkPort>
  /** The endpoint file to publish in. Default: `<stateDir>/hub.addr`. */
  endpoint?: string
  stateDir?: string
  profilesPath?: string
  profiles?: Record<string, RawProfile>
  sendPolicy?: Partial<SendPolicy>
  /** The transport to serve on; the platform decides the default. */
  transport?: Transport
  /** Called when a client asks the daemon to stop. */
  onStopRequest?: () => void
  /** Paths shown by `health` so a failure can be debugged. */
  diagnostics?: Diagnostics
}

export async function main(opts: MainOptions): Promise<Daemon> {
  const stateDir = opts.stateDir ?? defaultStateDir()
  const profiles = opts.profiles ?? loadProfiles(opts.profilesPath ?? defaultProfilesPath())
  // One transport on every platform: a loopback TCP endpoint published in an
  // endpoint file.
  const endpoint = opts.endpoint ?? hubAddrPath()
  const transport = opts.transport ?? new TcpTransport()
  const daemon = await Daemon.create({
    transport,
    endpoint,
    diagnostics: opts.diagnostics ?? {
      hubEndpoint: endpoint,
      sidecarEndpoint: sidecarAddrPath(),
      stateDir,
      hubLog: join(stateDir, "hub.log"),
    },
    network: opts.network,
    profiles,
    stateDir,
    sendPolicy: opts.sendPolicy ?? sendPolicyFromEnv(),
    onStopRequest: opts.onStopRequest,
  })
  await daemon.listen()
  return daemon
}

const invokedAsScript =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedAsScript) {
  main({
    // The adapter resolves the endpoint: the published loopback endpoint.
    network: async () => new WaSidecar(),
  })
    .then((daemon) => {
      console.log(`wa hub listening on ${daemon.endpoint}`)
      const shutdown = () => {
        void daemon.close().then(() => process.exit(0))
      }
      process.on("SIGINT", shutdown)
      process.on("SIGTERM", shutdown)
    })
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e)
      process.exit(1)
    })
}
