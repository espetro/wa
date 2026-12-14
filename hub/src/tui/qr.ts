// QR codes as terminal half blocks: one character cell carries two vertically stacked modules,
// drawn as an upper half block "▀" whose foreground is the top module and background the bottom
// one. Colors are ANSI palette indexes (black 0 on white 7), so a scanner sees dark on light
// whatever the terminal's theme is.

import { encode } from "uqr"

/** The QR code of a payload as rows of modules (true = dark), with a quiet zone around it. */
export function qrMatrix(payload: string, quiet = 2): boolean[][] {
  const { data } = encode(payload, { ecc: "L", border: quiet })
  return data
}

export const QR_DARK = 0
export const QR_LIGHT = 7

/** What a terminal cell shows for the module pair `top` over `bottom`. */
export interface QrCell {
  fg: number
  bg: number
}

/** The matrix as rows of half-block cells: ceil(rows / 2) rows, `size` columns. */
export function qrCells(matrix: boolean[][]): QrCell[][] {
  const out: QrCell[][] = []
  for (let y = 0; y < matrix.length; y += 2) {
    const top = matrix[y] ?? []
    const bottom = matrix[y + 1]
    out.push(top.map((dark, x) => ({ fg: dark ? QR_DARK : QR_LIGHT, bg: bottom?.[x] === true ? QR_DARK : QR_LIGHT })))
  }
  return out
}
