import assert from "node:assert/strict"
import { test } from "node:test"
import { qrMatrix, qrPlainLines, qrTerminalLines } from "../../src/cli/qr.ts"
import { qrMatrix as tuiQrMatrix } from "../../src/tui/qr.ts"

test("cli qrMatrix shares the TUI matrix and renders ANSI and plain half-blocks", () => {
  const payload = "2@ABCDEF,QR-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD-PAYLOAD"
  assert.deepEqual(qrMatrix(payload), tuiQrMatrix(payload))
  const ansi = qrTerminalLines(payload)
  const plain = qrPlainLines(payload)
  assert.equal(ansi.length, plain.length)
  assert.ok(ansi.length > 5)
  assert.ok(ansi.every((l) => l.endsWith("\u001b[0m")))
  assert.ok(plain.some((l) => l.includes("█")))
  assert.throws(() => qrMatrix("x".repeat(5000)), /too long|capacity|data/i)
})
