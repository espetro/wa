// The preview's read-only gate. Every NDJSON request line the browser sends goes through
// guardLine before it reaches the hub: only an allowlist of read methods passes, and the
// `auth` field is replaced with the real token here, server-side, so the browser never has it.

export const READ_METHODS: ReadonlySet<string> = new Set(["status", "chats", "read", "search", "draft.list", "subscribe"])

export type GuardResult = { forward: string } | { reply: string }

function reject(id: unknown, code: string, message: string): GuardResult {
  const safeId = typeof id === "number" || typeof id === "string" ? id : null
  return { reply: JSON.stringify({ id: safeId, error: { code, message } }) + "\n" }
}

/** Decide what to do with one request line (no trailing newline needed). */
export function guardLine(line: string, token: string): GuardResult {
  let msg: unknown
  try {
    msg = JSON.parse(line)
  } catch {
    return reject(null, "bad_request", "preview: invalid JSON")
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return reject(null, "bad_request", "preview: request must be an object")
  }
  const req = msg as Record<string, unknown>
  const method = req.method
  if (typeof method !== "string" || !READ_METHODS.has(method)) {
    return reject(
      req.id,
      "denied",
      `preview is read-only: ${typeof method === "string" ? method : "(no method)"} is blocked`,
    )
  }
  return { forward: JSON.stringify({ ...req, auth: token }) + "\n" }
}

/** Accepts only requests from a page this server itself served (blocks cross-site and rebinding). */
export function originAllowed(origin: string | undefined, port: number): boolean {
  if (!origin) return false
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`
}
