# Where the sockets live, and why they are not moving yet

## The problem

The sidecar socket lives in a per-user temporary directory:

| What | Where |
|---|---|
| Hub socket | `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock` |
| Sidecar socket | `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `$TMPDIR/wa-<uid>/sidecar.sock` |

`TMPDIR` on macOS is `/var/folders/vd/<hash>/T`. The operating system purges that directory. The purge unlinks the socket file, but it does not stop the process that owns it: the sidecar keeps running with its listener open on an inode that no longer has a name.

Both sides of that break are silent. The sidecar is alive, the hub is alive, and the socket path is gone, so a connect fails with `ENOENT` while both processes report themselves as healthy.

## What wa does about it now

The sidecar owns its socket path. It watches the path every second and re-creates it when the file disappears, and it never unlinks the path of the listener that replaced it.

The hub re-dials the path on every request that finds nothing listening, so it recovers on its own once the socket is back.

`wa doctor` tells the three failures apart, and `wa sidecar restart` repairs the two that need a repair:

- `connected`: the sidecar answered and WhatsApp is linked.
- `up`: the sidecar answered but WhatsApp is not connected. The sidecar is fine; the phone link is not.
- `unreachable`: nothing answers on the socket. `wa sidecar restart` brings it back.

## The recommendation: move the sockets out of the temporary directory

The socket path should move to a directory the operating system does not purge, next to the rest of wa's state:

| What | Recommended where |
|---|---|
| Hub socket | `$XDG_RUNTIME_DIR/wa/hub.sock` when `$XDG_RUNTIME_DIR` is set, else `$XDG_STATE_HOME/wa/run/hub.sock` (default `~/.local/state/wa/run/hub.sock`) |
| Sidecar socket | the same directory, `sidecar.sock` |

`$XDG_RUNTIME_DIR` is already the right answer on Linux, where it is a per-user directory the system does not purge. The change is only for the fallback, which today is `$TMPDIR`.

The reason this was not done in the same change as the recovery is that the move has consequences that need their own migration:

1. Two sidecars must never run on one `session.db`. The socket path is what tells the hub which sidecar to talk to, so the path and the session database have to move together.
2. The path is part of the cross-version contract. A hub from one version and a sidecar from another have to agree on it, and `WA_SIDECAR_SOCKET` and `WA_SOCKET` exist for exactly that. Moving the default means a version skew has to be handled explicitly instead of by accident.
3. The old socket path has to keep working, or an upgrade breaks every installation that has a sidecar already running.

The recovery work makes the current path survivable, which is what the owner needs today. The move is a separate, versioned change with a migration, not a side effect of a bug fix.

## What the move has to include

- A migration that moves `session.db` and the sockets together, or a fallback that reads the old path when the new one is empty.
- A compatibility window where both the old and the new path are tried, so a sidecar from the previous version still gets found.
- A new default in `hub/src/cli/paths.ts` and the matching `SocketPath()` in the Go sidecar, plus a check that the two agree.
- A note in `docs/INSTALL.md` and `docs/ARCHITECTURE.md`, because the path is visible to anyone who has to clean up a stale socket by hand.
