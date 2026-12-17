// Terminal QR rendering for `wa pair --qr`.
//
// The pairing QR payload is a long opaque string; a phone cannot scan a
// printed string, so the CLI renders it as a real QR code in the terminal.
// Each character cell carries two vertically stacked modules drawn as a
// half block "▀": the foreground is the top module, the background the bottom
// one. Colours are the ANSI palette indexes 0 (black) and 7 (white), so a
// scanner sees dark on light whatever the terminal theme is.

import { encode } from "uqr"

/** The QR code of a payload as rows of modules (true = dark), with a quiet zone. */
export function qrMatrix(payload: string, quiet = 2): boolean[][] {
  const { data } = encode(payload, { ecc: "L", border: quiet })
  return data
}

const DARK = 0
const LIGHT = 7

/**
 * The QR code as terminal lines. Each line holds two module rows: "▀" with
 * the top module in the foreground colour and the bottom one in the
 * background colour.
 */
export function qrTerminalLines(payload: string, quiet = 2): string[] {
  const matrix = qrMatrix(payload, quiet)
  const lines: string[] = []
  for (let y = 0; y < matrix.length; y += 2) {
    const top = matrix[y] ?? []
    const bottom = matrix[y + 1]
    let line = ""
    for (let x = 0; x < top.length; x++) {
      const fg = top[x] === true ? DARK : LIGHT
      const bg = bottom?.[x] === true ? DARK : LIGHT
      line += `\u001b[38;5;${fg}m\u001b[48;5;${bg}m▀`
    }
    line += "\u001b[0m"
    lines.push(line)
  }
  return lines
}

/** The same QR code without colours, for logs and non-tty output. */
export function qrPlainLines(payload: string, quiet = 2): string[] {
  const matrix = qrMatrix(payload, quiet)
  const lines: string[] = []
  for (let y = 0; y < matrix.length; y += 2) {
    const top = matrix[y] ?? []
    const bottom = matrix[y + 1]
    let line = ""
    for (let x = 0; x < top.length; x++) {
      line += top[x] === true && bottom?.[x] === true ? "█" : top[x] === true ? "▀" : bottom?.[x] === true ? "▄" : " "
    }
    lines.push(line.replace(/\s+$/, ""))
  }
  return lines
}
