// PII scrubbing for diagnostics bundles: stable hashed aliases for chat ids
// and phone numbers, secrets redacted outright, message text never included.

import { createHash } from "node:crypto"

/** Stable short alias so ids can be correlated across a bundle without exposure. */
export function hashId(value: string): string {
  return "h_" + createHash("sha256").update(value).digest("hex").slice(0, 12)
}

const JID = /[\w.+-]+@(?:s\.whatsapp\.net|g\.us|lid|broadcast|newsletter)/g
const PHONE = /\+\d[\d\s().-]{6,}\d|\b\d{10,15}\b/g
const SECRET = /\b[A-Za-z0-9_-]{32,}\b/g
const SENSITIVE_KEY = /token|secret|password|passwd|auth|credential/i
// Keys whose values are content, not metadata: never allowed in a bundle.
const CONTENT_KEY = new Set(["text", "body", "content", "preview", "caption", "message"])

export function scrubString(s: string): string {
  return s
    .replace(JID, (m) => hashId(m))
    .replace(PHONE, (m) => hashId(m.replace(/\D/g, "")))
    .replace(SECRET, "[redacted]")
}

export function scrubValue(v: unknown): unknown {
  if (typeof v === "string") return scrubString(v)
  if (Array.isArray(v)) return v.map(scrubValue)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) || CONTENT_KEY.has(k.toLowerCase()) ? "[redacted]" : scrubValue(val)
    }
    return out
  }
  return v
}

/** Scrub the last `maxLines` lines of JSONL (or plain text) for a bundle. */
export function scrubJsonl(text: string, maxLines = 200): string {
  const lines = text.split("\n").filter((l) => l.trim())
  const tail = lines.slice(-maxLines)
  return tail
    .map((line) => {
      try {
        return JSON.stringify(scrubValue(JSON.parse(line)))
      } catch {
        return scrubString(line)
      }
    })
    .join("\n") + (tail.length ? "\n" : "")
}
