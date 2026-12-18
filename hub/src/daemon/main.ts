// Entry point: wires the daemon to the unix socket, the token/audit state
// dir, the profiles file and an injected NetworkPort factory. WP1's real
// adapter (hub/src/adapters/wa-sidecar.ts) plugs in via `network`.

import { existsSync, readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { NetworkPort } from "../ports.ts"
import type { RawProfile } from "../profile.ts"
import { WaSidecar, socketPath as sidecarSocketPath } from "../adapters/wa-sidecar.ts"
import { Daemon } from "./daemon.ts"
import type { SendPolicy } from "./sendguard.ts"
import { UnixSocketTransport } from "./transport.ts"

export function defaultStateDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(base, "wa")
}

export function defaultSocketPath(env: Record<string, string | undefined> = process.env): string {
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "wa", "hub.sock")
  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  return join(tmpdir(), `wa-${uid}`, "hub.sock")
}

export function defaultProfilesPath(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config")
  return join(base, "wa", "profiles.json")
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
  socketPath?: string
  stateDir?: string
  profilesPath?: string
  profiles?: Record<string, RawProfile>
  sendPolicy?: Partial<SendPolicy>
}

export async function main(opts: MainOptions): Promise<Daemon> {
  const stateDir = opts.stateDir ?? defaultStateDir()
  const profiles = opts.profiles ?? loadProfiles(opts.profilesPath ?? defaultProfilesPath())
  const hubSocket = opts.socketPath ?? defaultSocketPath()
  const daemon = await Daemon.create({
    transport: new UnixSocketTransport(),
    socketPath: hubSocket,
    diagnostics: { hubEndpoint: hubSocket, sidecarEndpoint: sidecarSocketPath(), stateDir, hubLog: join(stateDir, "hub.log") },
    network: opts.network,
    profiles,
    stateDir,
    sendPolicy: opts.sendPolicy ?? sendPolicyFromEnv(),
  })
  await daemon.listen()
  return daemon
}

const invokedAsScript =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedAsScript) {
  main({
    network: async () => new WaSidecar(),
  })
    .then((daemon) => {
      console.log(`wa hub listening on ${daemon.socketPath}`)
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
