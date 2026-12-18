// `wa status` and the MCP `wa_status` tool share this: ask the hub for `health`,
// and against a hub that predates it (unknown method) fall back to `status`.

import { healthFromWire, type HubHealth } from "../health.ts"
import { HubError, isHubError, type HubClient } from "./hubclient.ts"

/** The `health` wire result, or the plain `status` wire result from an older hub. */
export async function fetchStatus(client: Pick<HubClient, "call">): Promise<Record<string, unknown>> {
  try {
    const res = await client.call("health")
    if (res && typeof res === "object") return res as Record<string, unknown>
    throw new HubError("internal", "health returned no object")
  } catch (e) {
    if (isHubError(e) && e.code === "bad_request" && /unknown method/i.test(e.message)) {
      const res = await client.call("status")
      return res && typeof res === "object" ? (res as Record<string, unknown>) : {}
    }
    throw e
  }
}

/** The parsed health when the hub sent one; null for a legacy `status` shape. */
export function asHealth(res: Record<string, unknown>): HubHealth | null {
  return healthFromWire(res)
}
