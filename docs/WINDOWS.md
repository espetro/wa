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

## The TUI grid check

`node scripts/release-diagnostics/native-tui-windows.mjs` is built to prove the compiled TUI renders the same character grid on Windows as the Node oracle does. It runs on `windows-latest` in CI on every push in two modes, against `dist/wa.exe`, the same fake hub (`scripts/release-diagnostics/fake-hub.ts`) and the same oracle (`nodeOracle()` in `native-tui.mjs`) the POSIX release trace uses: fixture `fixtureOptions(1800000000000)`, 120x30, `en`.

The mechanism is `scripts/release-diagnostics/conpty-driver.py`, the Windows counterpart of `pty-driver.py`: it relays the driver's stdin and stdout through a ConPTY created by pywinpty 3.0.3, which is the virtual terminal Windows Terminal itself uses. `render` mode compares the initial frame and the `open` action — the keys that arrive today — cell for cell against the oracle's `screen()`, and fails loudly on any divergence. `canary` mode then sends Up and asserts the known key-delivery limitation: the message cursor must not move, because scriptc's stdin cannot deliver arrow keys. The observed and oracle grids are written to `.release-evidence/tui-windows-grids.txt` and uploaded as the `windows-tui-grids` CI artifact, alongside `tui-windows.json` and `tui-windows-canary.json`.

**Why the check is split.** `wa.exe` draws the fixture grid correctly inside ConPTY — the render comparison is green — but it cannot receive arrow keys at all. The stdin path inside the scriptc-compiled binary reads fd 0 with `ReadFile`, which only returns characters; arrow keys arrive as console input records with no character, so they are never delivered. scriptc's Windows `setRawMode` clears `ENABLE_LINE_INPUT`, `ENABLE_ECHO_INPUT` and `ENABLE_PROCESSED_INPUT` but never sets `ENABLE_VIRTUAL_TERMINAL_INPUT`, the flag libuv sets in raw mode that makes the console synthesize `\x1b[A`-style sequences for ReadFile. The `Probe ConPTY key translation` and `Probe scriptc stdin under ConPTY` CI steps print the evidence in the job log: a Node process inside the same ConPTY receives `\r`, `k`, `j`, `\x1b[A` and `\x1b[B` intact after `setRawMode(true)`, while a scriptc-compiled probe receives the plain characters batched and no escape sequences at all.

The narrowest fix is in scriptc, not in wa: its Windows raw-mode path needs `ENABLE_VIRTUAL_TERMINAL_INPUT` added to the console input mode, matching the libuv behavior its comment claims to translate. A draft upstream issue is in `docs/scriptc-windows-stdin-issue.md` for owner approval. Until a scriptc release carries that, the compiled TUI on a real Windows console has the same gap — plain keys may arrive, arrow keys cannot — so this is a product defect, and the canary exists to turn red the day it is fixed so `trace` mode (the full strict comparison, still the default when the script runs bare) can be promoted back into CI. What the run proves today: ConPTY delivers keys correctly, `wa.exe` renders the identical grid for every key that reaches it, and the missing piece is entirely inside scriptc's stdin. What it does not prove: the legacy console host (conhost without ConPTY), the Windows Terminal tab itself, real hardware or real GPUs, mouse or bracketed-paste edge cases, and phone pairing, which still needs a human with a phone.

The same command runs on POSIX for local verification: it picks `pty-driver.py` and `dist/wa-observability` there, `render` and `canary` pass (the canary is the positive control — arrows do move the cursor), `trace` runs the full strict comparison, and `WA_TUI_BINARY`, `WA_TUI_DRIVER` and `WA_TUI_PYTHON` override any of it.

## What is not proven yet

- The compiled TUI cannot receive arrow keys on a Windows console: scriptc's stdin reads fd 0 with `ReadFile` and its raw mode never sets `ENABLE_VIRTUAL_TERMINAL_INPUT`, so arrow-key input records carry no character and never arrive. This is proven by the ConPTY probes in CI and is a scriptc limitation, not a wa rendering bug; see "The TUI grid check".
- The TUI has only been run inside ConPTY on `windows-latest`. The legacy console host and Windows Terminal itself are untested.
- The doctor names the per-user directory ACL as the access control for the state directory and the token file, but it does not read the ACL. On Windows that check is a claim, not a measurement.
- The native binary is built and smoke-tested on `windows-latest` only. It has not been run on a real desktop.
- Pairing a phone and talking to WhatsApp on Windows is not covered by any test: the smoke never touches a live session.
- Only x64 is built. Windows on ARM runs the x64 binary through emulation, which is not tested.

## The gate

`.github/workflows/ci.yml` builds `wa.exe` on `windows-latest`, runs the Go sidecar's tests as Windows binaries, drives the built binary through `scripts/windows-smoke.sh`, and then runs the ConPTY TUI grid check above. The smoke runs against an isolated profile (`HOME`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA` and `TEMP` point into a temporary directory) and says out loud what it cannot prove.
