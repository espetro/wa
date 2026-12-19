// Process wrapper around the existing synthetic TUI fake hub. The parent
// diagnostics runner supplies isolated TMPDIR/XDG/WA paths and stops this
// process with SIGTERM. No real WhatsApp session is read or created.

import { startFakeHubExt, TUI_TOKEN } from "../../hub/test/tui/fake-hub-ext.ts"
import { fixtureOptions } from "../../hub/test/tui/fixture.ts"

const hub = await startFakeHubExt(fixtureOptions(1800000000000))
let closing = false

async function close(): Promise<void> {
  if (closing) return
  closing = true
  await hub.close()
  process.exit(0)
}

process.on("SIGTERM", () => void close())
process.on("SIGINT", () => void close())
process.stdout.write(JSON.stringify({ type: "ready", endpoint: hub.path, token: TUI_TOKEN }) + "\n")
