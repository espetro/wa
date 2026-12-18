# Windows

wa runs natively on Windows x64: one `wa.exe` with the Go sidecar embedded in it, no WSL2 and no runtime dependency on Node or Go. This page says how it works there and what is still unproven.

## Paths

Windows has no XDG directories and no uid, so wa maps its paths onto the platform's own layout.

| What | Windows | Elsewhere |
|---|---|---|
| State | `%LOCALAPPDATA%\wa` | `$XDG_STATE_HOME/wa`, else `~/.local/state/wa` |
| Config | `%APPDATA%\wa` | `$XDG_CONFIG_HOME/wa`, else `~/.config/wa` |
| Session | `%LOCALAPPDATA%\wa\session.db` | `$XDG_STATE_HOME/wa/session.db` |
| Hub endpoint | `%LOCALAPPDATA%\wa\hub.addr` | `$XDG_STATE_HOME/wa\hub.addr` |
| Sidecar endpoint | `%LOCALAPPDATA%\wa\sidecar.addr` | `$XDG_STATE_HOME/wa\sidecar.addr` |

There is no runtime directory any more and no socket path on any platform: every platform speaks loopback TCP and finds its peer in a published endpoint file. See `docs/TRANSPORT.md`.

The mapping lives in `hub/src/cli/paths.ts` and takes the platform and the environment as explicit inputs, so the Windows paths are asserted by tests on any host. The Go sidecar has the same mapping in `sidecar/internal/sidecar/paths.go`.

## Modes

Windows has no POSIX ownership and no POSIX modes. A `chmod 0600` there does not make a file private: Node's Windows chmod can only toggle the read-only attribute, so it would make a secret file unwritable instead.

Every place that used to set a mode now goes through `chmodSecure` and `mkdirSecure` in `hub/src/platform.ts`. They apply the mode on unix and do nothing on Windows, where the per-user directory ACL is the access control. `wa doctor` reports the state directory, the token file and the session database as passing on Windows, with the ACL named as the reason, instead of reporting a false mode failure.

## The hub endpoint

The hub serves the same transport on every platform: a loopback TCP endpoint published in an address file. On Windows that is the only option, and it is now the only option everywhere.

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

The token is the access control. A TCP port has no 0600 mode, so the per-user state directory and the token are what keep the hub private. The comparison is constant time.

Two daemons never share an endpoint. A published address that still answers is refused, the same way a live unix socket is refused.

`WA_HUB_ADDR` overrides the address file path. `WA_SOCKET` is still read as an alias for it; the name is left over from the unix socket days and the value names an endpoint file, not a socket.

## The client sites

Every client reads the address file instead of a socket path: the CLI, the MCP server, the TUI and `wa doctor`. The TUI re-reads it on every reconnect, because the daemon publishes a new port when it restarts.

## The sidecar endpoint

The sidecar has the same answer. It binds `127.0.0.1` on an ephemeral port and publishes the endpoint in `sidecar.addr`:

```
host=127.0.0.1
port=5124
token=<64 hex characters>
```

A client reads the file, dials the port and sends `token <the token>` as the first line. Every request also carries the token in an `auth` field, and a request without it is refused. macOS and Linux are the same now: there is no unix socket left to serve.

The sidecar answers a `shutdown` request, which is how the hub stops it on Windows: there is no signal to send. The sidecar wa spawns is recorded in `sidecar.pid`, and only a pid whose command line names `wa-sidecar serve` on our endpoint file is ever signalled, so `wa sidecar stop` and `wa sidecar restart` cannot take down a process wa does not own.

`wa-sidecar linked` reads the session store and says whether it holds a linked device. It never talks to WhatsApp, so pairing can be confirmed without a network.

`WA_SIDECAR_ADDR` overrides the address file path. `WA_SIDECAR_SOCKET` is still read as an alias for it.

## Stopping the daemon

Windows delivers no catchable `SIGTERM`, so the daemon cannot be asked to stop with a signal. `wa daemon stop` therefore asks the daemon to stop over the transport it already serves: the daemon answers the `daemon.stop` request from the human token and then shuts down.

If the daemon does not answer, it is killed only after the operating system has confirmed that the pid is this wa binary or the Node development entrypoint. The identity comes from `Win32_Process` through PowerShell (image name, executable path and command line), so it works in the compiled binary. A pid that belongs to any other program is refused and left running.

## Installing

`install.ps1` installs the native build: it downloads `wa-<version>-windows-x64.zip`, verifies its SHA-256 against the release `SHA256SUMS` manifest with `Get-FileHash`, checks that the archive holds exactly `wa.exe`, installs it into `%LOCALAPPDATA%\Programs\wa` and offers to put that directory on the user `PATH`. It needs no WSL2 and no administrator rights.

`install-wsl.ps1` is the old WSL2 installer, kept for setups that cannot run the native binary. It is the only script that uses `wslpath` or `wsl.exe`.

## What is not proven yet

- The TUI has not been run on a Windows console. The smoke test drives the CLI, not the interactive interface.
- The doctor names the per-user directory ACL as the access control for the state directory and the token file, but it does not read the ACL. On Windows that check is a claim, not a measurement.
- The native binary is built and smoke-tested on `windows-latest` only. It has not been run on a real desktop.
- Pairing a phone and talking to WhatsApp on Windows is not covered by any test: the smoke never touches a live session.
- Only x64 is built. Windows on ARM runs the x64 binary through emulation, which is not tested.

## The gate

`.github/workflows/ci.yml` builds `wa.exe` on `windows-latest`, runs the Go sidecar's tests as Windows binaries, and drives the built binary through `scripts/windows-smoke.sh`. The smoke runs against an isolated profile (`HOME`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA` and `TEMP` point into a temporary directory) and says out loud what it cannot prove.
