import { createImage, drawImage, type Frame, freeImage, runApp } from "tui"

// 8x8 opaque red square, RGBA.
const px = new Uint8Array(8 * 8 * 4)
for (let i = 0; i < 8 * 8; i++) {
  px[i * 4] = 255
  px[i * 4 + 3] = 255
}
const img = createImage(px, 8, 8)

function view(frame: Frame) {
  drawImage(frame, { x: 0, y: 0, columns: 8, rows: 4 }, img)
}

const app = runApp({ view })
freeImage(app.frame, img)
if (process.env.TUI_SDK_FIRST_FRAME) {
  app.exit(0)
}
