import { type Frame, type Key, paint, text, truncate, widthOf } from "tui"
import type { Chat, Status } from "./model.ts"

export type Phase = "loading" | "ready" | "error"

export interface ChatState {
  phase: Phase
  chats: Chat[]
  status: Status | null
  error: string
  /** Index into chats of the highlighted row. */
  cursor: number
  /** First visible row. */
  scroll: number
}

export interface ChatAppDeps {
  /** Fetches status and the chat list; read-only daemon calls only. */
  load: () => Promise<{ chats: Chat[]; status: Status }>
  /** Chat ids with a pending agent draft, for the draft marker. */
  drafts?: ReadonlySet<string>
  /** Called whenever state changes; the app redraws from it. */
  onChange?: () => void
}

export interface ChatApp {
  state: ChatState
  view: (frame: Frame) => void
  /** Re-fetches from the daemon. */
  refresh: () => Promise<void>
  /** Handles a key; true when the app consumed it. `quit` asks the host to exit. */
  keys: (key: Key, quit: () => void) => boolean
}

const HEADER_ROWS = 1
const FOOTER_ROWS = 1

function clamp(value: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, value))
}

export function createChatApp(deps: ChatAppDeps): ChatApp {
  const state: ChatState = {
    phase: "loading",
    chats: [],
    status: null,
    error: "",
    cursor: 0,
    scroll: 0,
  }
  const drafts = deps.drafts ?? new Set<string>()

  async function refresh() {
    state.phase = "loading"
    deps.onChange?.()
    try {
      const result = await deps.load()
      state.chats = result.chats.map((chat) => ({ ...chat, draft: drafts.has(chat.id) || chat.draft }))
      state.status = result.status
      state.phase = "ready"
      state.error = ""
      state.cursor = clamp(state.cursor, 0, Math.max(0, state.chats.length - 1))
    } catch (error) {
      state.phase = "error"
      state.error = error instanceof Error ? error.message : String(error)
    }
    deps.onChange?.()
  }

  function ensureVisible(visible: number) {
    const count = state.chats.length
    if (count === 0) {
      state.scroll = 0
      return
    }
    state.cursor = clamp(state.cursor, 0, count - 1)
    if (state.cursor < state.scroll) {
      state.scroll = state.cursor
    } else if (state.cursor >= state.scroll + visible) {
      state.scroll = state.cursor - visible + 1
    }
    state.scroll = clamp(state.scroll, 0, Math.max(0, count - visible))
  }

  function view(frame: Frame) {
    const rect = frame.rect
    const list = {
      x: rect.x,
      y: rect.y + HEADER_ROWS,
      columns: rect.columns,
      rows: Math.max(0, rect.rows - HEADER_ROWS - FOOTER_ROWS),
    }
    const styles = frame.styles
    const theme = frame.theme

    const muted = styles.style(theme.muted)
    const primary = styles.style(theme.primary)
    const warning = styles.style(theme.warning)
    const info = styles.style(theme.info)
    const heading = styles.style(theme.heading)
    const selection = theme.selection ? styles.style(theme.selection) : 0

    const statusText =
      state.phase === "loading"
        ? "loading…"
        : state.phase === "error"
          ? `error: ${state.error}`
          : state.status?.connected
            ? "connected"
            : "disconnected"
    text(frame, rect.x, rect.y, truncate(`wa  ${statusText}  ${state.chats.length} chats`, rect.columns), heading, rect)

    if (state.phase === "ready" && state.chats.length === 0) {
      text(frame, list.x, list.y, "no chats", muted, rect)
    }

    ensureVisible(list.rows)
    const end = Math.min(state.chats.length, state.scroll + list.rows)
    for (let row = state.scroll; row < end; row++) {
      const y = list.y + (row - state.scroll)
      const rowRect = { x: list.x, y, columns: list.columns, rows: 1 }
      if (row === state.cursor && selection) {
        paint(frame, rowRect, selection)
      }
      drawChatRow(frame, state.chats[row], rowRect, {
        muted,
        primary,
        warning,
        info,
      })
    }

    const hint = "j/k move · g/G ends · r reload · q quit"
    text(frame, rect.x, rect.y + rect.rows - 1, truncate(hint, rect.columns), muted, rect)
  }

  function keys(key: Key, quit: () => void): boolean {
    if (key.name === "char" && !key.ctrl && !key.alt) {
      const count = state.chats.length
      switch (key.base) {
        case "j":
          if (count > 0) {
            state.cursor = Math.min(count - 1, state.cursor + 1)
          }
          return true
        case "k":
          if (count > 0) {
            state.cursor = Math.max(0, state.cursor - 1)
          }
          return true
        case "g":
          if (key.shift) {
            state.cursor = Math.max(0, count - 1)
          } else {
            state.cursor = 0
            state.scroll = 0
          }
          return true
        case "r":
          void refresh()
          return true
        case "q":
          quit()
          return true
      }
    }
    switch (key.name) {
      case "down":
        if (state.chats.length > 0) {
          state.cursor = Math.min(state.chats.length - 1, state.cursor + 1)
        }
        return true
      case "up":
        if (state.chats.length > 0) {
          state.cursor = Math.max(0, state.cursor - 1)
        }
        return true
      case "home":
        state.cursor = 0
        state.scroll = 0
        return true
      case "end":
        state.cursor = Math.max(0, state.chats.length - 1)
        return true
      case "pageup":
        state.cursor = Math.max(0, state.cursor - Math.max(1, 10))
        return true
      case "pagedown":
        state.cursor = Math.min(Math.max(0, state.chats.length - 1), state.cursor + Math.max(1, 10))
        return true
      default:
        return false
    }
  }

  return { state, view, refresh, keys }
}

interface RowStyles {
  muted: number
  primary: number
  warning: number
  info: number
}

interface RowRect {
  x: number
  y: number
  columns: number
  rows: number
}

function drawChatRow(frame: Frame, chat: Chat, rect: RowRect, styles: RowStyles) {
  let cx = rect.x
  const right = rect.x + rect.columns

  // Marker column: pinned, mention, draft — palette styles only.
  if (chat.pinned) {
    cx = text(frame, cx, rect.y, "*", styles.primary)
  }
  if (chat.mentioned) {
    cx = text(frame, cx, rect.y, "@", styles.warning)
  }
  if (chat.draft) {
    cx = text(frame, cx, rect.y, "~", styles.info)
  }
  if (chat.pinned || chat.mentioned || chat.draft) {
    cx = text(frame, cx, rect.y, " ", 0)
  }

  // Unread badge.
  if (chat.unread > 0) {
    const badge = `[${chat.unread > 99 ? "99+" : chat.unread}]`
    cx = text(frame, cx, rect.y, badge, styles.warning)
    cx = text(frame, cx, rect.y, " ", 0)
  }

  const previewBudget = Math.max(0, right - cx - 2)
  const preview = chat.preview ? `  ${truncate(chat.preview, previewBudget)}` : ""
  const nameBudget = Math.max(0, right - cx - widthOf(preview))
  const shown = truncate(chat.name, nameBudget)
  const nameWidth = widthOf(shown)
  const nameStyle = chat.unread > 0 ? { bold: true } : 0
  text(frame, cx, rect.y, shown, nameStyle, rect)
  if (preview) {
    text(frame, cx + nameWidth, rect.y, preview, styles.muted, rect)
  }
}
