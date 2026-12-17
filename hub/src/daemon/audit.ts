// Append-only audit log: one AuditEntry per line, JSONL, no bodies and no raw jids.

import { appendFileSync } from "node:fs"
import { chmodSecure, mkdirSecure } from "../platform.ts"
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
      mkdirSecure(dir)
      try {
        chmodSecure(dir, 0o700)
      } catch {
        // best effort; the dir may already exist with other owners
      }
      this.prepared = true
    }
    appendFileSync(this.path, JSON.stringify(e) + "\n")
    try {
      chmodSecure(this.path, 0o600)
    } catch {
      // best effort
    }
  }
}
