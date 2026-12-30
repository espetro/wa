// Browser side of the e2e rig: a wterm terminal wired to the PTY bridge.
// /pty carries raw bytes both ways; /ctl carries JSON control (resize).
// window.__waTerm is exposed for the playwright suite to read the screen.

import { WTerm, WebSocketTransport } from "@wterm/dom"
import "@wterm/dom/css"

declare global {
  interface Window {
    __waTerm?: WTerm
    __waReady?: Promise<void>
  }
}

const params = new URLSearchParams(location.search)
const cols = Number(params.get("cols") ?? 120)
const rows = Number(params.get("rows") ?? 36)
const persona = params.get("persona") ?? "live"
const proto = location.protocol === "https:" ? "wss" : "ws"
const base = `${proto}://${location.host}`

const term = new WTerm(document.getElementById("terminal")!, {
  cols,
  rows,
  autoResize: true,
})
window.__waTerm = term

const ctl = new WebSocket(`${base}/ctl`)
ctl.onopen = () => {
  const send = () => ctl.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }))
  send()
  term.onResize = (c, r) => ctl.send(JSON.stringify({ type: "resize", cols: c, rows: r }))
}

window.__waReady = term.init().then(() => {
  const ws = new WebSocketTransport({
    url: `${base}/pty?cols=${term.cols}&rows=${term.rows}&persona=${persona}`,
    onData: (data) => term.write(data),
  })
  ws.connect()
  term.onData = (data) => ws.send(data)
  term.onBinary = (data) => ws.send(data)
  term.focus()
})
