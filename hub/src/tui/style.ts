// Style helpers that stay inside scriptc's static tier.
//
// `{ ...style, bold: true }` builds the object's keys in whatever order the
// source style happened to have them, and the native build observes that key
// order (SC6014). Copying the fields into one literal, in the StyleInput
// order, keeps Node and native identical.

import type { StyleInput } from "tui"

/**
 * `style` (or none) with `overrides` applied field by field; every field the
 * overrides leave unset carries over. One literal, so the key order is the
 * StyleInput order on both runtimes.
 */
export function restyle(style: StyleInput | undefined, overrides: StyleInput): StyleInput {
  const s = style ?? {}
  return {
    fg: overrides.fg ?? s.fg,
    bg: overrides.bg ?? s.bg,
    bold: overrides.bold ?? s.bold,
    dim: overrides.dim ?? s.dim,
    italic: overrides.italic ?? s.italic,
    underline: overrides.underline ?? s.underline,
    inverse: overrides.inverse ?? s.inverse,
    strikethrough: overrides.strikethrough ?? s.strikethrough,
    link: overrides.link ?? s.link,
  }
}
