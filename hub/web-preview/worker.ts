// Runs the real wa TUI (hub/src/tui/main.ts) in a Web Worker. Stand-ins for process.stdout,
// process.stdin and process.env take the TUI's terminal output to the page and its keys from it,
// following the tui-sdk docs' live examples.

/// <reference lib="webworker" />

import { installProcessShim, type ShimMessage } from "./process-shim.ts"

const shim = installProcessShim((message) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  self.postMessage(message)
})

self.addEventListener("message", (event: MessageEvent<ShimMessage>) => {
  const message = event.data
  if (message.type === "start") {
    shim.resize(message.columns, message.rows)
    // Imported only now, after the process stand-in is in place.
    import("../src/tui/main.ts")
      .then(({ runTui }) =>
        // The token is a placeholder: the preview server swaps in the real one server-side.
        runTui({ token: "preview", socket: "preview", profile: "human" }),
      )
      .then((code) => shim.exit(code))
      .catch((error: unknown) => shim.write(`\x1b[31m${String(error)}\x1b[0m\r\n`))
  } else {
    shim.handle(message)
  }
})
