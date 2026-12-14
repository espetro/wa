import { GhosttyCore } from "@wterm/ghostty"
import { Terminal, useTerminal } from "@wterm/react"
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"

// Keys a page would scroll or move focus with go to the TUI instead.
const PAGE_KEYS = new Set([" ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"])

function App() {
  const { ref, write, focus } = useTerminal()
  const worker = useRef<Worker | null>(null)
  const grid = useRef({ columns: 100, rows: 32 })
  const [core, setCore] = useState<GhosttyCore | null>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    GhosttyCore.load().then(setCore).catch((e: unknown) => console.error(e))
  }, [])

  useEffect(() => {
    if (!ready) return
    const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
    worker.current = w
    w.addEventListener("message", (event: MessageEvent<{ type: string; data?: string; code?: number }>) => {
      if (event.data.type === "write" && event.data.data) write(event.data.data)
      else if (event.data.type === "exit") write(`\r\n[wa TUI exited (${event.data.code ?? 0}); reload to restart]\r\n`)
    })
    w.postMessage({ type: "start", ...grid.current })
    return () => {
      w.terminate()
      worker.current = null
    }
  }, [ready, write])

  return (
    <>
      <div className="bar">
        <b>wa TUI preview</b> · same source as <code>hub/src/tui/main.ts</code> · read-only: send, drafts and mark-read are blocked
      </div>
      <div
        className="term"
        onClick={focus}
        onKeyDown={(e) => {
          if (PAGE_KEYS.has(e.key) && !e.metaKey && !e.defaultPrevented) e.preventDefault()
        }}
      >
        {core && (
          <Terminal
            ref={ref}
            core={core}
            autoResize
            cursorBlink={false}
            renderer="webgl"
            scrollbackLines={0}
            style={{ height: "100%" }}
            onReady={(t) => {
              grid.current = { columns: t.cols, rows: t.rows }
              setReady(true)
              focus()
            }}
            onResize={(columns, rows) => {
              grid.current = { columns, rows }
              worker.current?.postMessage({ type: "resize", columns, rows })
            }}
            onData={(data) => worker.current?.postMessage({ type: "data", data })}
          />
        )}
      </div>
    </>
  )
}

createRoot(document.getElementById("root")!).render(<App />)
