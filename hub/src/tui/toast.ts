// The toast: a small notice in the top right corner.
//
// The TUI has no room for a stack of messages, and a notice that takes the
// whole width tells the user more than they need. So a toast is a box in the
// top right: a title, a line of body, and a way to dismiss it. It goes away
// on its own after a few seconds.
//
// The state is here, not in the controller: a toast is a queue with a
// deadline, and it needs no hub and no I/O.

import { type Frame, type Rect, type StyleInput, text, truncate, widthOf, wrap } from "tui"
import type { Theme } from "tui"
import { restyle } from "./style.ts"

/** How a toast reads: the tone of the border and the title. */
export type ToastTone = "info" | "success" | "warning" | "error"

/** One toast on screen. */
export interface Toast {
  /** The title, bold on the first row. */
  title: string
  /** The body, wrapped under the title. */
  body: string
  /** The tone of the border and the title. */
  tone: ToastTone
  /** When it came, in milliseconds since the epoch. */
  at: number
}

/** How long a toast stays on screen, in milliseconds. */
export const TOAST_MS = 5000

/** The toast queue: the toast on screen and the ones waiting for it. */
export interface ToastQueue {
  /** The toast on screen, or null. */
  current: Toast | null
  /** The toasts that came after it. */
  pending: Toast[]
}

/** A queue with nothing on screen. */
export function emptyToasts(): ToastQueue {
  return { current: null, pending: [] }
}

/**
 * Puts a toast on screen.
 *
 * A toast that is already on screen is not shown twice: the new one waits
 * for it, so a burst of messages does not push the first one out of view.
 */
export function pushToast(queue: ToastQueue, toast: Omit<Toast, "at">, now: number): ToastQueue {
  const full: Toast = { ...toast, at: now }
  if (queue.current === null) return { current: full, pending: queue.pending }
  return { current: queue.current, pending: [...queue.pending, full] }
}

/**
 * The toast to show now.
 *
 * A toast older than TOAST_MS is gone, and the next one takes its place.
 */
export function currentToast(queue: ToastQueue, now: number): Toast | null {
  if (queue.current === null) return null
  if (now - queue.current.at < TOAST_MS) return queue.current
  const next = queue.pending[0]
  if (next === undefined) return null
  return { ...next, at: now }
}

/** The queue with the toast that expired dropped and the next one on screen. */
export function advanceToasts(queue: ToastQueue, now: number): ToastQueue {
  const toast = currentToast(queue, now)
  if (toast === null) return { current: null, pending: queue.pending }
  if (queue.current !== null && now - queue.current.at >= TOAST_MS) {
    return { current: toast, pending: queue.pending.slice(1) }
  }
  return queue
}

/** How many toasts are waiting behind the one on screen. */
export function pendingToasts(queue: ToastQueue): number {
  return queue.current === null ? queue.pending.length : queue.pending.length
}

const TONE_BORDER: Record<ToastTone, (theme: Theme) => StyleInput> = {
  info: (theme) => theme.info,
  success: (theme) => theme.success,
  warning: (theme) => theme.warning,
  error: (theme) => theme.destructive,
}


/**
 * The toast, drawn in the top right corner.
 *
 * The box has a border on the left and on the right, in the tone's color, and
 * the body inside it. It never covers more than the width it needs, and never
 * more than 60 columns.
 */
export function drawToast(frame: Frame, rect: Rect, toast: Toast | null, pending: number): void {
  if (toast === null) return
  const theme = frame.theme
  const border = TONE_BORDER[toast.tone](theme)
  const maxWidth = Math.min(60, rect.columns - 6)
  if (maxWidth < 12) return
  const inner = maxWidth - 4
  const bodyLines = toast.body === "" ? [] : wrap(toast.body, inner)
  const rows = (toast.title === "" ? 0 : 1) + bodyLines.length + 2
  const width = Math.min(
    maxWidth,
    Math.max(
      widthOf(toast.title) + 4,
      ...(bodyLines.length > 0 ? bodyLines.map((line) => widthOf(line) + 4) : []),
    ),
  )
  const x = rect.x + rect.columns - width - 2
  const y = rect.y + 1
  if (x < rect.x || y + rows > rect.y + rect.rows) return
  const box = { x, y, columns: width, rows }
  const line = { x, y, columns: width, rows: 1 }
  // The two side bars, in the tone's color.
  for (let row = 0; row < rows; row++) {
    text(frame, x, y + row, "│", border, line)
    text(frame, x + width - 1, y + row, "│", border, line)
  }
  const contentX = x + 2
  const contentWidth = Math.max(1, width - 4)
  let row = y
  if (toast.title !== "") {
    text(frame, contentX, row, truncate(toast.title, contentWidth), restyle(border, { bold: true }), line)
    row += 1
  }
  for (const bodyLine of bodyLines) {
    if (row >= y + rows - 1) break
    text(frame, contentX, row, truncate(bodyLine, contentWidth), theme.muted, line)
    row += 1
  }
  if (pending > 0) {
    const more = `+${pending}`
    if (row < y + rows - 1) {
      text(frame, x + width - 2 - widthOf(more), row, more, theme.muted, line)
    }
  }
}
