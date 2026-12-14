// The Node `process` surface tui-sdk and the wa TUI use, backed by postMessage.

type Listener = (value: never) => void

export type ShimMessage =
  | { type: "start"; columns: number; rows: number }
  | { type: "data"; data: string }
  | { type: "resize"; columns: number; rows: number }

export type ShimOut = { type: "write"; data: string } | { type: "exit"; code: number }

export interface Shim {
  resize(columns: number, rows: number): void
  handle(message: ShimMessage): void
  write(data: string): void
  exit(code: number): void
}

export function installProcessShim(post: (message: ShimOut) => void): Shim {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const input: Listener[] = []
  const resizes: Listener[] = []
  const size = { columns: 80, rows: 24 }
  const write = (data: string) => post({ type: "write", data })

  const stdout = {
    isTTY: true,
    get columns() {
      return size.columns
    },
    get rows() {
      return size.rows
    },
    write(data: string | Uint8Array) {
      write(typeof data === "string" ? data : decoder.decode(data))
      return true
    },
    on(event: string, listener: Listener) {
      if (event === "resize") resizes.push(listener)
      return stdout
    },
    off: () => stdout,
    once: () => stdout,
    removeListener: () => stdout,
  }
  const stdin = {
    isTTY: true,
    setRawMode: () => stdin,
    setEncoding: () => stdin,
    on(event: string, listener: Listener) {
      if (event === "data") input.push(listener)
      return stdin
    },
    off: () => stdin,
    once: () => stdin,
    removeListener: () => stdin,
    resume: () => stdin,
    pause: () => stdin,
  }
  const exit = (code = 0) => post({ type: "exit", code })

  Object.assign(globalThis, {
    process: {
      stdout,
      stdin,
      stderr: { isTTY: false, write: () => true },
      env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      argv: ["node", "wa"],
      pid: 1,
      platform: "browser",
      cwd: () => "/",
      on: () => undefined,
      off: () => undefined,
      once: () => undefined,
      removeListener: () => undefined,
      exit,
    },
  })
  if (!("setImmediate" in globalThis)) {
    Object.assign(globalThis, {
      setImmediate: (cb: (...a: unknown[]) => void, ...a: unknown[]) => setTimeout(cb, 0, ...a),
    })
  }

  return {
    resize(columns, rows) {
      size.columns = columns
      size.rows = rows
    },
    handle(message) {
      if (message.type === "data") {
        const bytes = encoder.encode(message.data)
        for (const fn of input) (fn as (chunk: Uint8Array) => void)(bytes)
      } else if (message.type === "resize") {
        size.columns = message.columns
        size.rows = message.rows
        for (const fn of resizes) (fn as () => void)()
      }
    },
    write,
    exit,
  }
}
