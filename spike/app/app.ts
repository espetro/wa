import { runApp } from "tui"
import { WaClient, socketPath } from "./client.ts"
import { normalizeChats, normalizeStatus } from "./model.ts"
import { createChatApp } from "./view.ts"

const client = new WaClient(socketPath())

// WA_DRAFTS="jid,jid" marks chats with a pending agent draft (mock until the hub exists).
const drafts = new Set(
  (process.env.WA_DRAFTS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
)

const chatApp = createChatApp({
  drafts,
  load: async () => {
    const [status, chats] = await Promise.all([
      client.call("status"),
      client.call("chats", { limit: 100 }),
    ])
    return {
      status: normalizeStatus(status),
      chats: normalizeChats(chats, drafts),
    }
  },
  onChange: () => app.redraw(),
})

const app = runApp({
  view: chatApp.view,
  keys: (key) => chatApp.keys(key, () => app.exit(0)),
  mouse: true,
})

void chatApp.refresh()

// The start-time benchmarks draw one frame, then quit.
if (process.env.TUI_SDK_FIRST_FRAME) {
  app.exit(0)
}
