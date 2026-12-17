// The platform facts the rest of the code branches on.
//
// The platform is carried as a plain string on purpose: scriptc's type
// checker does not see the NodeJS namespace, so `NodeJS.Platform` does not
// compile in the native build.

import { chmodSync, mkdirSync } from "node:fs"

/** `process.platform` on the host. */
export function currentPlatform(): string {
  return process.platform
}

/**
 * True on Windows, where POSIX ownership and modes do not exist.
 *
 * Windows has no uid either: `process.getuid` is missing and Go's
 * `os.Getuid` returns -1. Identity there comes from the user name.
 */
export function isWindows(platform: string = currentPlatform()): boolean {
  return platform === "win32"
}

/**
 * Apply a POSIX mode, best effort.
 *
 * On Windows there are no POSIX modes. Node's chmod can only toggle the
 * read-only attribute there, so a 0600 chmod would make a secret file
 * unwritable and a 0700 one says nothing at all. The per-user directory ACL
 * is the access control on Windows, so the call is skipped.
 */
export function chmodSecure(path: string, mode: number, platform: string = currentPlatform()): void {
  if (isWindows(platform)) return
  try {
    chmodSync(path, mode)
  } catch {
    // best effort
  }
}

/**
 * Create a directory that holds secrets.
 *
 * The mode is ignored on Windows, where the parent directory's ACL decides
 * who can read the contents.
 */
export function mkdirSecure(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
}
