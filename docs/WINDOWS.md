# Windows

The Windows port is in progress. This page says what works there today, how it works, and what is still unproven.

## Paths

Windows has no XDG directories and no uid, so wa maps its paths onto the platform's own layout.

| What | Windows | Elsewhere |
|---|---|---|
| State | `%LOCALAPPDATA%\wa` | `$XDG_STATE_HOME/wa`, else `~/.local/state/wa` |
| Config | `%APPDATA%\wa` | `$XDG_CONFIG_HOME/wa`, else `~/.config/wa` |
| Runtime | `%LOCALAPPDATA%\wa\runtime\<USERNAME>` | `$XDG_RUNTIME_DIR/wa`, else `$TMPDIR/wa-<uid>` |
| Session | `%LOCALAPPDATA%\wa\session.db` | `$XDG_STATE_HOME/wa/session.db` |
| Hub endpoint | `%LOCALAPPDATA%\wa\hub.addr` | `$XDG_RUNTIME_DIR/wa/hub.sock` |
| Sidecar socket | `%LOCALAPPDATA%\wa\runtime\<USERNAME>\sidecar.sock` | `$XDG_RUNTIME_DIR/wa/sidecar.sock` |

The runtime directory is keyed on the user name rather than a uid, because Windows has no uid: `process.getuid` is missing and Go's `os.Getuid` returns -1, so every account would share one directory.

The mapping lives in `hub/src/cli/paths.ts` and takes the platform and the environment as explicit inputs, so the Windows paths are asserted by tests on any host. The Go sidecar has the same mapping in `sidecar/internal/sidecar/paths.go`.

## Modes

Windows has no POSIX ownership and no POSIX modes. A `chmod 0600` there does not make a file private: Node's Windows chmod can only toggle the read-only attribute, so it would make a secret file unwritable instead.

Every place that used to set a mode now goes through `chmodSecure` and `mkdirSecure` in `hub/src/platform.ts`. They apply the mode on unix and do nothing on Windows, where the per-user directory ACL is the access control. `wa doctor` reports the state directory, the token file and the session database as passing on Windows, with the ACL named as the reason, instead of reporting a false mode failure.

## The hub endpoint

The compiled runtime has no unix socket on Windows, so the hub cannot serve the socket path it serves everywhere else.

The daemon binds `127.0.0.1` on an ephemeral port and publishes the endpoint in an address file:

```
host=127.0.0.1
port=5123
token=<64 hex characters>
```

A client reads the address file, dials the port and presents the token as the first line of the connection:

```
token <the token>
```

The daemon reads that line before the NDJSON framing starts, so the framing itself does not change: every request and every event is the same line-delimited JSON it is on unix.

The token is the access control. A Windows socket has no 0600 mode, so the per-user state directory and the token are what keep the hub private. The comparison is constant time.

Two daemons never share an endpoint. A published address that still answers is refused, the same way a live unix socket is refused.

`WA_HUB_ADDR` overrides the address file path, the way `WA_SOCKET` overrides the socket path.

## The client sites

Every client reads the address file instead of a socket path on Windows: the CLI, the MCP server, the TUI and `wa doctor`. The TUI re-reads it on every reconnect, because the daemon publishes a new port when it restarts.

## What is not there yet

- The sidecar speaks unix sockets only. It has no Windows transport, so the hub on Windows has no network port: it reports `connected:false` and the doctor reports the sidecar as unreachable. That is the state of the port, not a passing check.
- `wa daemon stop` refuses on Windows. The check that a pid still belongs to this wa binary reads `/proc` or `ps`, and neither exists there, so the daemon is never signalled and has to be stopped by hand.
- The process identity of a pid (`processCommand`, `processExecutable`) has no Windows implementation.
- The TUI has not been run on a Windows console.
- The installers and the release assets have no Windows target yet.

## The gate

`.github/workflows/ci.yml` builds `wa.exe` on `windows-latest`, runs the Go sidecar's tests as Windows binaries, and drives the built binary through `scripts/windows-smoke.sh`. The smoke runs against an isolated profile (`HOME`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA` and `TEMP` point into a temporary directory) and says out loud what it cannot prove.
