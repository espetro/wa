// Append-only audit log: one AuditEntry per line, JSONL, no bodies and no raw jids.

import { appendFileSync, chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { AuditEntry, AuditPort } from "../ports.ts"

export class AuditLog implements AuditPort {
  private path: string
  private prepared = false

  constructor(path: string) {
    this.path = path
  }

  record(e: AuditEntry): void {
    if (!this.prepared) {
      const dir = dirname(this.path)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(dir, 0o700)
      } catch {
        // best effort; the dir may already exist with other owners
      }
      this.prepared = true
    }
    appendFileSync(this.path, JSON.stringify(e) + "\n")
    try {
      chmodSync(this.path, 0o600)
    } catch {
      // best effort
    }
  }
}
