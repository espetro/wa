// Whether the sidecar may send.
//
// The sidecar is the network layer: it sends when the hub tells it to, and
// the hub only tells it to when the resolved interaction mode is `rw`. The
// mode is a configuration value (see hub/src/config.ts), not a code path:
// the device mode decides whether the sidecar may send at all.
//
// The rules that keep a linked account safe are not here: the warmup window
// lives in the hub (see hub/src/onboard/warmup.ts) and the SendGuard limits
// live in the hub too. This only decides whether the network layer is
// allowed to send at all, and it follows the device mode.
//
// `WA_SIDECAR_ALLOW_SEND=1` (or `true`, `yes`, `on`) turns sending on.
// `WA_SIDECAR_ALLOW_SEND=0` (or `false`, `no`, `off`) turns it off.
// When unset, the device mode decides: `rw` sends, `r` does not.

import { readConfigFile, resolveModes, modeMaySend } from "../config.ts"

/** Whether the sidecar may send, given an environment. */
export function sidecarAllowSend(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.WA_SIDECAR_ALLOW_SEND
  if (raw !== undefined) {
    const value = raw.trim().toLowerCase()
    if (value === "1" || value === "true" || value === "yes" || value === "on") return true
    if (value === "0" || value === "false" || value === "no" || value === "off") return false
  }
  // No explicit override: the device mode decides. The mode comes from the
  // config file as well as the environment, so a device configured `rw` in
  // `~/.config/wa/config.json` may send without an environment variable.
  const modes = resolveModes(readConfigFile(env), env)
  return modeMaySend(modes.device)
}

/** The `--allow-send` argument for the sidecar, when it needs one. */
export function allowSendArg(env: Record<string, string | undefined> = process.env): string[] {
  return sidecarAllowSend(env) ? ["--allow-send"] : []
}
