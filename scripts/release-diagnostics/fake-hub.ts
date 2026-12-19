// Process wrapper around the existing synthetic TUI fake hub. The parent
// diagnostics runner supplies isolated TMPDIR/XDG/WA paths and stops this
// process with SIGTERM. No real WhatsApp session is read or created.

import { existsSync, rmSync } from "node:fs"
import { startFakeHubExt, TUI_TOKEN } from "../../hub/test/tui/fake-hub-ext.ts"
import { emptyFixtureOptions, fixtureOptions, hostileFixtureOptions } from "../../hub/test/tui/fixture.ts"

const FIXTURES: Record<string, (nowMs?: number) => ReturnType<typeof fixtureOptions>> = {
  default: fixtureOptions,
  hostile: hostileFixtureOptions,
  empty: emptyFixtureOptions,
}
const fixtureFor = FIXTURES[process.env.WA_FAKE_FIXTURE ?? "default"] ?? fixtureOptions

const hub = await startFakeHubExt(fixtureFor(1800000000000))
let closing = false

// WA_FAKE_HUB_CTL names a file: while it exists the fake hub drops every live
// connection once, the way a hub restart would. The grid comparison uses it to
// exercise the reconnect path against the compiled binary.
const ctl = process.env.WA_FAKE_HUB_CTL
const ctlTimer = ctl
  ? setInterval(() => {
      if (existsSync(ctl)) {
        rmSync(ctl, { force: true })
        hub.dropConnections()
      }
    }, 100)
  : null

async function close(): Promise<void> {
  if (closing) return
  closing = true
  if (ctlTimer) clearInterval(ctlTimer)
  await hub.close()
  process.exit(0)
}

process.on("SIGTERM", () => void close())
process.on("SIGINT", () => void close())
process.stdout.write(JSON.stringify({ type: "ready", endpoint: hub.path, token: TUI_TOKEN }) + "\n")
