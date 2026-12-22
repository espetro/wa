// The TUI's connection to the hub: one HubClient, a subscription, and reconnect
// with backoff when the hub goes away. All hub calls go through HubClient.

import { HubClient, type HubClientOptions, isHubError } from "../cli/hubclient.ts"
import { readHubAddr } from "../hubaddr.ts"
import { isWindows } from "../platform.ts"

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline"

export interface HubConnectionOptions {
  socket?: string
  token?: string
  profile?: string
  timeoutMs?: number
  /** First reconnect delay in ms; doubles up to maxBackoffMs. Default 500. */
  backoffMs?: number
  maxBackoffMs?: number
  onEvent: (ev: Record<string, unknown>) => void
  onState: (state: ConnectionState, detail: string) => void
  onReconnect: () => void
}

export class HubConnection {
  private opts: HubConnectionOptions
  private client: HubClient | null = null
  private stopped = false
  private attempt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private state: ConnectionState = "connecting"

  constructor(opts: HubConnectionOptions) {
    this.opts = opts
  }

  get currentState(): ConnectionState {
    return this.state
  }

  private setState(state: ConnectionState, detail = ""): void {
    this.state = state
    this.opts.onState(state, detail)
  }

  private makeClient(): HubClient {
    const opts: HubClientOptions = { surface: "tui" }
    if (this.opts.socket !== undefined) opts.socket = this.opts.socket
    if (this.opts.token !== undefined) opts.token = this.opts.token
    if (this.opts.profile !== undefined) opts.profile = this.opts.profile
    if (this.opts.timeoutMs !== undefined) opts.timeoutMs = this.opts.timeoutMs
    if (isWindows()) {
      // Windows: the daemon publishes a loopback TCP endpoint in an address
      // file; the TUI re-reads it on every reconnect.
      opts.addr = readHubAddr()
    }
    return new HubClient(opts)
  }

  start(): void {
    if (this.stopped) return
    this.setState(this.attempt === 0 ? "connecting" : "reconnecting")
    const client = this.makeClient()
    this.client = client
    client.onClose((err) => {
      if (this.client !== client) return
      this.client = null
      if (this.stopped) return
      this.scheduleReconnect(err.message)
    })
    client
      .subscribe(undefined, (ev) => {
        if (this.stopped || this.client !== client) return
        this.opts.onEvent(ev)
      })
      .then(() => {
        if (this.stopped || this.client !== client) return
        this.attempt = 0
        this.setState("connected")
        this.opts.onReconnect()
      })
      .catch((err: unknown) => {
        if (this.client !== client) return
        client.close()
        this.client = null
        if (this.stopped) return
        const message = err instanceof Error ? err.message : String(err)
        this.scheduleReconnect(message)
      })
  }

  private scheduleReconnect(detail: string): void {
    if (this.stopped || this.timer !== null) return
    const base = this.opts.backoffMs ?? 500
    const cap = this.opts.maxBackoffMs ?? 10_000
    const delay = Math.min(cap, base * Math.pow(2, this.attempt))
    this.attempt++
    this.setState("reconnecting", detail)
    this.timer = setTimeout(() => {
      this.timer = null
      this.start()
    }, delay)
  }

  /** The live client, or null while disconnected. */
  get live(): HubClient | null {
    return this.client
  }

  /** Calls a method on the live client, or rejects when disconnected. */
  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const client = this.client
    if (!client) {
      return Promise.reject(new Error("hub is disconnected"))
    }
    return client.call(method, params)
  }

  close(): void {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const client = this.client
    this.client = null
    if (client) client.close()
    this.setState("offline")
  }
}

export function describeError(err: unknown): string {
  if (err instanceof Error) {
    if (isHubError(err)) return `${err.code}: ${err.message}`
    return err.message
  }
  return String(err)
}
