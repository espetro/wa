// The TUI's colors: ANSI palette indexes and the terminal's default fg/bg only.
//
// There is no hard-coded RGB anywhere in this file or in the views that use it.
// The terminal's background is read from the OSC 11 answer (tui-sdk puts it on
// the frame) and only decides which palette indexes read well; the colors
// themselves are always the terminal's own palette.
//
// NO_COLOR turns every color off: the roles fall back to the terminal's default
// fg/bg, with attributes only.

import { type Theme, defaultTheme } from "tui"

/** Whether the terminal's background is light or dark, as far as we can tell. */
export type Shade = "light" | "dark" | "unknown"

/** Whether the environment asks for no color at all. */
export function noColorRequested(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.NO_COLOR
  return value !== undefined && value !== ""
}

/**
 * The background as a `#rrggbb` string, from the OSC 11 answer on the frame.
 * The frame carries it only after the terminal answered; the answer is a
 * terminal's own color, never one this program chose.
 */
export function shadeOf(background: string | null): Shade {
  if (!background) return "unknown"
  if (background.length !== 7 || background.charAt(0) !== "#") return "unknown"
  const red = Number.parseInt(background.slice(1, 3), 16)
  const green = Number.parseInt(background.slice(3, 5), 16)
  const blue = Number.parseInt(background.slice(5, 7), 16)
  if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)) return "unknown"
  const light = (red * 0.2126 + green * 0.7152 + blue * 0.0722) / 255
  if (light < 0.35) return "dark"
  if (light > 0.7) return "light"
  return "unknown"
}

/**
 * The background from a `COLORFGBG` answer ("fg;bg"), where the background is
 * the second number: 0-6 and 8 are the dark palette's colors, 7 and 9-15 the
 * light ones. Terminals that answer OSC 11 are asked first; this is the
 * fallback for the ones that answer only COLORFGBG.
 */
export function shadeOfColorFgBg(answer: string): Shade {
  const parts = answer.trim().split(";")
  if (parts.length < 2) return "unknown"
  const background = Number.parseInt(parts[parts.length - 1], 10)
  if (!Number.isFinite(background)) return "unknown"
  if (background === 7 || background >= 9) return "light"
  if (background >= 0 && background <= 6) return "dark"
  return "unknown"
}

/**
 * The theme, built from the terminal's own palette.
 *
 * Dark terminals take cyan for what acts, yellow for what needs attention and
 * blue for what is worth knowing; light terminals take the darker, better
 * separated members of the same palette for the same roles. Nothing here is an
 * RGB color, and no role sets a background of its own: the selected row is
 * drawn by reversing the terminal's default fg/bg, so it reads on any theme.
 */
export function buildTheme(shade: Shade, noColor = false): Theme {
  if (noColor) {
    return {
      ...defaultTheme,
      primary: { bold: true },
      success: { bold: true },
      destructive: { bold: true },
      muted: { dim: true },
      highlight: { inverse: true },
      selected: { bold: true },
      code: {},
      link: { underline: true },
      heading: { bold: true },
      border: {},
      match: { inverse: true },
      disabled: { dim: true },
      hover: { underline: true },
      active: { bold: true },
      warning: { bold: true },
      info: {},
      selection: { inverse: true },
      focusBorder: { bold: true },
      surface: undefined,
    }
  }
  const dark = shade !== "light"
  const primary = dark ? 6 : 4
  const warning = dark ? 3 : 1
  const info = dark ? 4 : 6
  return {
    ...defaultTheme,
    primary: { fg: primary, bold: true },
    success: { fg: 2, bold: true },
    destructive: { fg: 1, bold: true },
    muted: { dim: true },
    // The selected row: the terminal's own fg and bg, swapped.
    highlight: { inverse: true },
    selected: { bold: true },
    code: { fg: info },
    link: { fg: info, underline: true },
    heading: { bold: true },
    border: {},
    match: { inverse: true },
    disabled: { dim: true },
    hover: { underline: true },
    active: { fg: primary, bold: true, underline: true },
    warning: { fg: warning, bold: true },
    info: { fg: info },
    selection: { inverse: true },
    focusBorder: { fg: primary, bold: true },
    // No surface: an "auto" surface is a tint of the terminal's background, and
    // that would be an RGB color in a cell.
    surface: undefined,
  }
}
