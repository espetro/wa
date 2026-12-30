# Native Windows build of wa: feasibility and plan

**Status (2026-12-18).** This memo is the decision record for slices 0 and 1, which
are now implemented on branch `agent/windows-native`. Slices 2, 3 and 4 (the
sidecar transport, `wa daemon stop` and the native release asset) followed it and
are implemented as well. The state of the port as it stands is in
[WINDOWS.md](WINDOWS.md). The memo's "never executed" caveat was
settled afterwards by the `windows-latest` CI job, which builds `wa.exe` and runs
it. The one deviation from the memo's toolchain: the Windows runtime pack is
linked with zig 0.16.0, not 0.14.1, because the pack's objects are built with
clang 21.1.0 and a different clang leaves symbols like `stat64i32` undefined.

Read-only decision memo. No product code was changed. Every build artifact lives under `/tmp`.

This memo records the plan as it was written. It no longer describes the code: the sidecar transport became loopback TCP with a published endpoint file, so the socket paths, the `--socket` flag and the `WA_SIDECAR_SOCKET` variable named below are history. The current state of the port is in [WINDOWS.md](WINDOWS.md).

## 1. Summary

**Recommendation: loopback TCP for Windows, unix sockets unchanged on macOS and Linux.**

The hub daemon is a one-process NDJSON server that the CLI, the TUI and the MCP server connect to, and the Go sidecar is a second NDJSON server the hub talks to. Both are addressed by a filesystem socket path today. Node's `net` module on Windows does not implement AF_UNIX: `server.listen(path)` and `net.connect({ path })` create and open a **named pipe** (`\\.\pipe\<name>`), never a unix socket. The Go sidecar's `net.Listen("unix", ...)` therefore cannot be reached by Node on Windows, and Node's named pipe cannot be reached by Go's `net.Dial("unix", ...)` either. Something has to change on one side of every edge.

Loopback TCP is the smallest honest diff that keeps both sides in their native language. The daemon binds `127.0.0.1` on an ephemeral port, writes the chosen port plus a per-session bearer token into an address file under the state directory, and clients read that file and dial `127.0.0.1:<port>`. The token is what the unix socket's filesystem permissions were doing: on Windows there is no `chmod 0600` on a socket, so the token plus the loopback bind is the access control. The unix socket path stays exactly as it is on macOS and Linux, so the transport change is additive and behind one interface that already exists for this purpose (`hub/src/daemon/transport.ts:17-21`, whose header comment says a named pipe or loopback transport can implement the same interface later).

**Compile result: the full hub cross-compiles to Windows today.** `SCRIPTC_TARGET=x86_64-windows-gnu` with zig 0.14.1 and `@scriptc/runtime-win32-x64-msvc` 0.5.2 produced a 17,116,160-byte `PE32+ executable (console) x86-64, for MS Windows` with exit code 0 and a single non-blocking warning (SC6101). The Go sidecar cross-compiles with `CGO_ENABLED=0 GOOS=windows GOARCH=amd64` and passes `go vet` for the Windows target. The compiled binary's import table contains both Winsock2 (`WS2_32.dll`) and the named-pipe APIs (`CreateNamedPipeW`, `ConnectNamedPipe`), so the runtime needed for loopback TCP is already linked in.

**What could not be settled here:** no Windows host and no wine on this machine, so the `.exe` was never executed. Format, import table and static coverage are verified; runtime behaviour on Windows is not. The open questions that only a Windows host can answer are listed in section 9.

**Smallest shippable slice:** a Windows binary that starts, creates its state directory, and answers `wa daemon status` over loopback TCP, with no WhatsApp pairing. Everything else (TUI, MCP, sidecar, pairing) comes after that gate.

## 2. What was actually built

Toolchain used:

- scriptc 0.5.2 (`~/.local/share/mise/installs/github-vercel-labs-scriptc/latest/bin/scriptc`)
- zig 0.14.1 (`~/.local/share/mise/installs/zig/0.14.1/zig`); the default zig on this host is 0.17.1, but scriptc needs `< 0.15` for `zig cc`
- `@scriptc/runtime-win32-x64-msvc` 0.5.2, extracted to `/tmp/packs/win32/package`
- Go 1.27.4

Cross-build command, run from the worktree root:

```
export PATH="$HOME/.local/share/mise/installs/zig/0.14.1:$PATH"
SCRIPTC_RUNTIME_PACK=/tmp/packs/win32/package \
  WA_TARGET=x86_64-windows-gnu GOOS=windows GOARCH=amd64 WA_OUT=/tmp/dist/wa.exe \
  pnpm -C hub build:native
```

Output (exit 0):

```
==> building Go sidecar (windows/amd64)
==> embedding sidecar payload
sidecar raw=18866688 bytes gzip=7227439 bytes sha256=b8e250ac1abdccd4825cce2c28044dda56ce145abf7ad777517c70f41ee5cc60 -> hub/src/sidecar/payload.ts
==> compiling wa with scriptc 0.5.2 (target: x86_64-windows-gnu)
SC6101: 1 function that likely runs often uses untyped values
/tmp/dist/wa.exe
==> built /tmp/dist/wa.exe
```

SC6101 is a performance warning and is not a release blocker under the current gate.

Artifact:

```
$ file /tmp/dist/wa.exe
/tmp/dist/wa.exe: PE32+ executable (console) x86-64, for MS Windows
$ ls -l /tmp/dist/wa.exe
-rwxr-xr-x  17116160  /tmp/dist/wa.exe
```

Import table of the compiled binary: `KERNEL32.dll` (`CreateNamedPipeW`, `ConnectNamedPipe`, `PeekNamedPipe`, `SetNamedPipeHandleState`), `WS2_32.dll` (`socket`, `bind`, `listen`, `accept`, `connect`, `getaddrinfo`, `setsockopt`, `getsockname`), `ADVAPI32.dll`, plus the `api-ms-win-crt-*` UCRT set. Both loopback sockets and named pipes are already in the binary.

Go sidecar alone:

```
$ cd sidecar && CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -o /tmp/wa-sidecar.exe ./cmd/wa-sidecar
build ok
$ GOOS=windows GOARCH=amd64 go vet ./...
vet ok
$ file /tmp/wa-sidecar.exe
/tmp/wa-sidecar.exe: PE32+ executable (console) x86-64, for MS Windows
```

Static coverage on the Windows target:

```
$ scriptc coverage hub/src/cli/main.ts     # SCRIPTC_TARGET=x86_64-windows-gnu
11063 statements analysed, 11063 compile statically (100%), npm package uqr static
$ scriptc coverage hub/src/tui/main.ts
7866 statements analysed, 100% static
```

No `Intl`/ICU blocker: the TUI's i18n uses an ICU-free MessageFormat subset, and there is no `Intl.` usage in `hub/src`.

Caveats on the above:

- The `.exe` was never executed. There is no wine on this host (`which wine wine64` finds nothing), so only the file format and the import table are verified.
- `pnpm -C hub build:native` must run before any direct `scriptc build`: `hub/src/sidecar/payload.ts` is generated and gitignored, and a bare `scriptc build hub/src/cli/main.ts` fails with `error SC0001: Cannot find module './payload.ts'`.
- `hub/vite.config.ts` already appends `.exe` to the sidecar binary name for `GOOS=windows`, and `hub/src/sidecar/supervisor.ts:46` already extracts it as `wa-sidecar.exe` on `win32`. The sidecar extraction and spawn path is Windows-aware today.

## 3. Transport decision

### Recommended: loopback TCP on Windows only

Concrete shape:

- **Who listens.** The hub daemon (`hub/src/daemon/transport.ts`) and the Go sidecar (`sidecar/internal/sidecar/server.go`) each bind `127.0.0.1` on port 0 and read the assigned port.
- **Where the endpoint is recorded.** An address file next to the state's other files: `<stateDir>/hub.addr` and `<stateDir>/sidecar.addr`, each holding `port=<n>` and `token=<token>`. `hub/src/cli/paths.ts` already owns the state dir resolution and `WA_SOCKET` / `WA_SIDECAR_SOCKET` overrides; the address files slot in there without a new top-level concept.
- **Who connects.** `hub/src/cli/hubclient.ts:91` (`connect({ path: this.path })`), `hub/src/cli/daemon.ts:15` (probe), `hub/src/cli/sidecar.ts:17` (sidecar probe) and `hub/src/adapters/wa-sidecar.ts:102` (`connect({ path: this.path })`) all become `connect({ host: "127.0.0.1", port })` on Windows.
- **Auth.** The hub already requires a token on the first request (`hub/src/daemon/daemon.ts:398-421`, `TokenStore.resolve` at line 400). On Windows the socket's `0600` mode is not available, so the token becomes the load-bearing control: the address file carries a second token that the client must present to the transport itself, and the address file lives in a directory that only the user can read. The sidecar has **no** auth today (`sidecar/internal/sidecar/server.go:316-348` decodes lines with no credential check), so on Windows the sidecar address file must carry a token too, and the Go side needs a token check that does not exist yet. That is the one piece of genuinely new protocol work on the sidecar.
- **What happens to the unix socket paths on macOS and Linux.** Nothing. `socketPath()` keeps returning `$XDG_RUNTIME_DIR/wa/hub.sock` (or `$TMPDIR/wa-<uid>/hub.sock`) and the sidecar keeps `net.Listen("unix", ...)`. The transport selection is a platform branch inside the existing `Transport` interface, not a rewrite of the callers.

Why this is the smallest diff: the `Transport` interface (`hub/src/daemon/transport.ts:17-21`) already exists with `listen(path)`, `onConnection`, `close`, and `SocketConn` already implements the NDJSON framing over a `net.Socket` (`transport.ts:23-70`). A `TcpTransport` reuses `SocketConn` verbatim and only changes how the server is created and how the endpoint is published. `SocketConn` takes a `net.Socket`, and a TCP connection is a `net.Socket`, so no framing code changes at all.

### Why named pipes lose

Node supports named pipes natively (`net.createServer().listen("\\\\.\\pipe\\wa-hub")`), so the hub side is not the problem. The Go side is: Go's `net` package has no named-pipe listener, and the only widely used implementation is `github.com/Microsoft/go-winio`, a new dependency the sidecar does not have today. On top of that, the hub's plumbing is path-shaped throughout: `existsSync(socketPath())` (`hub/src/onboard/doctor.ts:128`), `chmodSync(sockPath, 0600)` (`transport.ts:103`), `mkdirSync(dirname(sockPath), { mode: 0700 })` (`transport.ts:83`), `rmSync(sockPath)` (`transport.ts:90`), `hub.pid` and `hub.log` in the state dir (`hub/src/cli/daemon.ts:9-10`), and `wa daemon status` printing `socket=... exists=...` (`daemon.ts:302`). A named pipe has no filesystem path, so every one of those call sites needs a Windows-specific alternative, and the doctor needs a different notion of "the socket exists". The winio dependency is also a supply-chain addition to a project that currently has zero third-party Go dependencies beyond whatsmeow.

### Why stdin/stdout loses

The hub has at least three concurrent clients by design: the CLI (`hub/src/cli/main.ts:111-113`), the TUI (`hub/src/tui/main.ts:311`) and the MCP server (`hub/src/cli/mcp.ts:273`), plus the sidecar connection the hub itself opens (`hub/src/daemon/main.ts:94` wires `new WaSidecar()`, which reads the sidecar's published endpoint file). A stdio pipe carries exactly one conversation. Worse, the sidecar is spawned by the hub and outlives it: `hub/src/sidecar/supervisor.ts:179-181` starts `wa-sidecar serve --session-db <path> --addr-file <path>` as a child process and the hub later reconnects to it as a separate client. There is no stdin/stdout channel that survives the hub exiting and the CLI attaching later to the same daemon. stdin/stdout is a good fit for a one-shot CLI, not for a daemon with a persistent identity and a token.

## 4. Every place the unix socket path touches

The path is not used in one place; it is used in about twenty, and they are not symmetric. Grouped by what has to change on Windows.

The tables below are the inventory as it was written. The sidecar half of it is history: the sidecar is not addressed by a socket path any more but by a published endpoint file, `sidecarAddrPath()` (`hub/src/cli/paths.ts:102`), and it is spawned with `--addr-file` (`hub/src/sidecar/supervisor.ts:179-181`).

Hub side, path is a filesystem socket:

| Site | Line | Use |
| --- | --- | --- |
| `hub/src/cli/paths.ts` | 27-31 | `socketPath()`: `WA_SOCKET` override, else `$XDG_RUNTIME_DIR/wa/hub.sock`, else `$TMPDIR/wa-<uid>/hub.sock` |
| `hub/src/cli/paths.ts` | 34-38 | `sidecarSocketPath()`: same shape, `sidecar.sock` |
| `hub/src/cli/paths.ts` | 41-43 | `tokenPath(profile)`: `<stateDir>/<profile>.token` |
| `hub/src/daemon/main.ts` | 21-25 | `defaultSocketPath()`: duplicates the path logic, with its own `process.getuid` fallback to 0 |
| `hub/src/daemon/main.ts` | 64-65 | `new UnixSocketTransport()` wired with the socket path |
| `hub/src/daemon/transport.ts` | 83, 85, 90, 101, 103 | `mkdirSync(dirname, 0700)`, `chmodSync(dirname, 0700)`, `rmSync(sockPath)`, `server.listen(sockPath)`, `chmodSync(sockPath, 0600)` |
| `hub/src/daemon/daemon.ts` | 189 | `transport.listen(this.socketPath)` |
| `hub/src/cli/hubclient.ts` | 81, 91 | client path default; `connect({ path: this.path })` |
| `hub/src/cli/daemon.ts` | 13-30 | `probe()`: `connect({ path })`, 500 ms timeout |
| `hub/src/cli/daemon.ts` | 302 | `wa daemon status` prints `socket=... exists=existsSync(socketPath())` |
| `hub/src/cli/sidecar.ts` | 15-30 | `probeSidecar()`: `connect({ path })` |
| `hub/src/adapters/wa-sidecar.ts` | 17-18, 102, 320 | sidecar path default; `connect({ path })` |
| `hub/src/sidecar/supervisor.ts` | 79, 81, 87, 91 | socket path, `--socket` argument, `WA_SIDECAR_SOCKET` in the child env |
| `hub/src/onboard/doctor.ts` | 92-93, 128 | hub and sidecar socket paths; `socket_exists: existsSync(hubSocket)` |
| `hub/src/tui/connection.ts` | 42-48 | builds a `HubClient` from the socket path |
| `hub/src/tui/main.ts` | 311 | passes the socket path into the TUI client |
| `hub/src/cli/main.ts` | 111-113 | `clientFor()` builds the `HubClient` |
| `hub/src/cli/mcp.ts` | 273 | MCP server builds a `HubClient` |
| `hub/src/importers/nchat.ts` | 497-513 | XDG config/state path helpers for the nchat importer (state, not socket, but the same directory family) |
| `hub/src/tui/keymap.ts` | 70-74 | `$XDG_CONFIG_HOME/wa/config.json` |

Go sidecar, path is a filesystem socket:

| Site | Line | Use |
| --- | --- | --- |
| `sidecar/internal/sidecar/server.go` | 42-51 | `SocketPath()`: `WA_SIDECAR_SOCKET`, else `$XDG_RUNTIME_DIR/wa/sidecar.sock`, else `filepath.Join(os.TempDir(), fmt.Sprintf("wa-%d", os.Getuid()))` |
| `sidecar/internal/sidecar/server.go` | 54-60 | `StateDir()`: `$XDG_STATE_HOME/wa` else `~/.local/state/wa` |
| `sidecar/internal/sidecar/server.go` | 189 | `os.MkdirAll(dir, 0700)` |
| `sidecar/internal/sidecar/server.go` | 194-200 | stale-socket probe: `net.DialTimeout("unix", path, 300ms)`; refuses to hijack a live socket, else removes the file |
| `sidecar/internal/sidecar/server.go` | 201 | `net.Listen("unix", path)` |
| `sidecar/internal/sidecar/server.go` | 205 | `os.Chmod(path, 0600)` |
| `sidecar/cmd/wa-sidecar/main.go` | 60 | `--socket` flag, default `sidecar.SocketPath()` |

Environment-variable surface (the same on both platforms, and the cleanest place to add a Windows override):

- `WA_SOCKET` (hub socket path), `WA_SIDECAR_SOCKET` (sidecar socket path), `WA_SIDECAR_BIN`, `WA_SESSION_DB`, `WA_PROFILE`, `WA_TOKEN`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`.

Tests that create real unix sockets and will need a Windows variant:

- `hub/test/cli/cli.test.ts:18-36` (asserts the POSIX `socketPath`/`tokenPath` shape and uses `WA_SOCKET`/`WA_TOKEN`)
- `hub/test/cli/fake-hub.ts:63` and `hub/test/tui/fake-hub-ext.ts:94` (create a `hub.sock` unix socket)
- `hub/test/cli/child-process.ts:44-45`, `hub/test/cli/daemon.test.ts:116-213`, `hub/test/cli/mcp.test.ts:108` (all set `WA_SOCKET` / `WA_SIDECAR_SOCKET` to an isolated path)

## 5. Windows paths and state directory

The Windows equivalents, all of which need a platform branch in `hub/src/cli/paths.ts` and `sidecar/internal/sidecar/server.go`:

| Concept | macOS/Linux | Windows |
| --- | --- | --- |
| State dir | `$XDG_STATE_HOME/wa` else `~/.local/state/wa` | `%LOCALAPPDATA%\wa` (for example `C:\Users\<user>\AppData\Local\wa`) |
| Session DB | `~/Library/Application Support/wa/session.db` on darwin, else XDG state (`hub/src/onboard/onboard.ts:87-95`) | `%LOCALAPPDATA%\wa\session.db` |
| Config | `$XDG_CONFIG_HOME/wa/profiles.json` (`hub/src/daemon/main.ts:27-30`) | `%APPDATA%\wa\profiles.json` |
| Runtime / socket dir | `$XDG_RUNTIME_DIR/wa` else `$TMPDIR/wa-<uid>` | `%LOCALAPPDATA%\wa\runtime` (a real directory, not a temp path that a cleanup task can wipe) |
| Token file | `<stateDir>/<profile>.token`, mode 0600 | `<stateDir>\<profile>.token`, protected by an ACL restricted to the user |
| Pid file | `<stateDir>/hub.pid` (`hub/src/cli/daemon.ts:9`) | `<stateDir>\hub.pid` |
| Log file | `<stateDir>/hub.log` (`hub/src/cli/daemon.ts:10`) | `<stateDir>\hub.log` |

`%LOCALAPPDATA%` is the right choice over `~/.local/state`: it is per-user, it is not synced to OneDrive by default, and it is the conventional home for application state on Windows. The `hub/src/onboard/onboard.ts:47` line already renders the platform name as "Windows" for `win32`, so the product knows about the platform even though it cannot run there yet.

### The uid problem

`hub/src/cli/paths.ts:8-10` returns 0 when `process.getuid` is missing, which it is on Windows. Every Windows user would therefore share `$TMPDIR/wa-0` and the same `hub.sock`, and the sidecar's `os.Getuid()` returns `-1` on Windows, so `sidecar/internal/sidecar/server.go:48` produces `wa--1`. Neither is safe. The fix is to stop deriving identity from a uid on Windows and use a per-user directory keyed on the user name instead, for example `%LOCALAPPDATA%\wa\runtime\<USERNAME>`. This also removes the shared-tmp-dir hazard that a per-user Windows profile does not have.

### Modes, signals and process identity

These are POSIX assumptions that silently break on Windows, and they are separate from the transport work:

- `chmod 0600` / `0700` does not exist on Windows. `hub/src/onboard/doctor.ts:105-123` checks the state dir is 0700 and the token file is 0600 and would report a false failure on Windows. The doctor needs a Windows branch that checks the ACL instead, or skips the mode check with an explicit "not applicable on Windows" status.
- `process.kill(pid, "SIGTERM")` (`hub/src/cli/daemon.ts:283`) does not deliver a catchable SIGTERM on Windows; it terminates the process immediately, and the Go sidecar's `os/signal` handler only sees `CTRL_C_EVENT`. `wa daemon stop` needs a Windows mechanism (a stop request over the transport, then a forced kill after a timeout).
- `/proc`, `ps` and `lsof` do not exist on Windows, so `processCommand` (`hub/src/cli/daemon.ts:67-84`) and `processExecutable` (`daemon.ts:90-110`) return null, and `looksLikeWaDaemon` (`daemon.ts:176-212`) then always returns false. That would silently turn the "refuse to signal a foreign pid" rule into "never signal anything", because `daemon stop` removes the pid file and reports "not running". The Windows equivalent for reading another process's command line is the ToolHelp32 snapshot API, or `Get-CimInstance Win32_Process` from PowerShell. This is the highest-risk Windows-specific item after the transport, because the current behaviour is a silent no-op rather than an error.
- The hub's own `SIGINT`/`SIGTERM` handlers (registered in `hub/src/cli/daemon.ts:240-261`) will not fire on Windows either, so the daemon would need a different shutdown trigger.

## 6. Build and CI plan

Two viable CI shapes:

**Cross-compile from Linux (fastest to stand up).** `hub/vite.config.ts` already accepts `WA_TARGET` and `GOOS`/`GOARCH`, and the Go sidecar cross-compiles cleanly, so a `windows-latest`-free pipeline is possible with the same zig and scriptc steps the linux job uses. Caveats: the Windows runtime pack is `@scriptc/runtime-win32-x64-msvc` (there is no win32-gnu pack), so the scriptc build links the MSVC runtime while the target triple is `x86_64-windows-gnu`; that combination worked here, but it is the thing to keep an eye on as scriptc and zig move.

**Native build on `windows-latest` (recommended for the release artifact).** scriptc publishes `scriptc-0.5.2-win32-x64-msvc.tar.gz` and the compiler itself runs on Windows x64, so the native job installs scriptc from the release asset, zig 0.14.1 via `npm i -g zig@0.14.1` or `choco`, and the win32 runtime pack from npm, then runs the same `pnpm -C hub build:native` with the host target. This removes the cross-linking question entirely and lets CI run the binary natively, which is the only way to satisfy the project's own rule that the artifact is the product.

Either way, the Windows job needs the same release battery the other platforms get: `go test ./...` and `go vet ./...` in `sidecar/` for the Windows target, the isolated hub suite, and a native smoke script. `.github/workflows/release.yml:284-323` currently hard-codes the expectation of 5 binaries, 20 assets and 23 files, so adding a Windows artifact means updating those three counts, and the packaging step has to produce a zip rather than a tarball for the Windows asset.

The `windows-note` job (`.github/workflows/release.yml:250-266`) is the explicit statement that v0.1.0 ships no native Windows binary. It must be replaced, not left in place, by the time a Windows asset is published, and `docs/INSTALL.md:16` and `docs/RELEASE.md:28` say the same thing.

## 7. Release asset naming that mise can auto-detect

Read from mise's asset matcher (`crates/mise-util`, `src/backend/asset_matcher.rs`):

- Windows OS pattern: `(?i)(?:\b|_)(?:mingw-w64|win(?:32|64|dows)?)(?:\b|_)`. A token `windows` or `win64` separated by word or underscore boundaries matches.
- x64 arch pattern: `(?:\b|_)(?:x86[_-]64|x64|amd64)(?:\b|_)`.
- On a Windows target, `.zip` scores 15, above tar.zst (12), tar.xz (11) and other tarballs (10). A non-archive scores 0.
- `.exe` and `.msi` get +100 on Windows and -100 elsewhere.
- Metadata assets are penalized -100: `.sha256`, `.sha256sums`, `.sig`, `.pem`, `.json`, `.txt` and friends. `SHA256SUMS` and the per-asset `.sha256` files therefore never get selected as the installable artifact.
- The executable inside an extracted archive is found by name: exact match on the tool name first, then a name containing it. On Windows the `.exe` extension is preserved.

**Conclusion:** publish `wa-<version>-windows-x64.zip` whose archive contains exactly one file named `wa.exe`. mise then finds the archive by OS and arch, prefers the zip, unpacks it, finds `wa.exe` by name and keeps the extension. Publish the checksum as `wa-<version>-windows-x64.zip.sha256` (and keep `SHA256SUMS`); both are ignored by the matcher as metadata and used by the installer instead.

The current naming for other platforms is `wa-$VERSION-$TARGET.tar.gz` (`install.sh:136`). The Windows asset should follow the same family: `wa-0.2.0-windows-x64.zip`.

## 8. PowerShell native install path

No WSL2. `install.ps1` today is a WSL2-only installer: it asserts WSL (`Assert-Wsl`, lines 53-76), maps paths through `wslpath` (144-172), and tells Windows users to run the linux-x64-musl build. A native installer is a different script, not a branch of that one.

Proposed `install.ps1` (native):

1. **Resolve the asset.** `wa-<version>-windows-x64.zip`, downloaded from the GitHub Release. Same asset the mise matcher picks, so the two installers cannot drift.
2. **Verify the checksum.** Download `wa-<version>-windows-x64.zip.sha256` (or read the release's `SHA256SUMS`), compute `Get-FileHash -Algorithm SHA256`, compare case-insensitively, and abort on mismatch. This mirrors `Get-ExpectedHash` in the current script (82-101).
3. **Install location.** `%LOCALAPPDATA%\Programs\wa\wa.exe`, created if absent. Per-user, no admin rights needed, not on `PATH` by default. Offer a second step that adds it to the user `PATH` via `[Environment]::SetEnvironmentVariable("Path", ..., "User")`. Keep the on-disk copy separate from the state directory: `%LOCALAPPDATA%\wa` stays state only, so wiping state never removes the binary.
4. **Extract.** `Expand-Archive` into a temp directory, move `wa.exe` into place, and delete the temp directory. Verify the archive contains exactly `wa.exe` and refuse to install otherwise, so a mis-built archive fails loudly.
5. **State directory.** The daemon creates `%LOCALAPPDATA%\wa` on first run and writes `hub.pid`, `hub.log`, `human.token`, `profiles.json` and the address files there. The installer does not need to create it, but it should print the path.
6. **Pid and socket files.** No socket file on Windows: the endpoint is an address file (`hub.addr`) plus an ephemeral port. The pid file is `<stateDir>\hub.pid`, a plain text integer, same as unix.
7. **Permissions.** The installer cannot set POSIX modes. It should rely on `%LOCALAPPDATA%` being per-user ACL by default, and the doctor should report the token file's ACL rather than a mode.

## 9. Risks that only a Windows host or `windows-latest` CI can settle

1. Does the compiled `wa.exe` start and run at all on Windows? Never executed here.
2. Does the scriptc runtime behave identically to Node for the paths that matter (NDJSON framing, timers, `process.kill`, `spawn` with `detached`)? `hub/src/cli/daemon.ts:215-230` spawns the daemon detached and relies on `child.unref()` and the pid file.
3. Does `process.kill(pid, 0)` (`daemon.ts:54-60`) work on Windows as an liveness probe? It maps to `OpenProcess`, which may fail for processes owned by other users; it also may succeed for a recycled pid, which is exactly the case `looksLikeWaDaemon` exists to catch.
4. Can the daemon be stopped at all on Windows, given no catchable SIGTERM? This needs a stop request over the transport.
5. Does the Go sidecar run as a spawned child on Windows (`supervisor.ts:85-92`) and can the hub kill it? Go's `os.Process.Signal` on Windows only supports `os.Kill`, which is immediate and uncatchable, so the sidecar's graceful shutdown path (`sidecar/cmd/wa-sidecar/main.go` waits for SIGINT/SIGTERM) never runs.
6. Does the TUI render correctly in Windows Terminal (conpty) and in the legacy console host? The TUI is a third-party terminal UI and this is the least predictable part of the port.
7. Does the clipboard branch at `hub/src/tui/clipboard.ts:68` (already `win32`-aware) work?
8. What is the real antivirus / Defender reaction to a self-extracting binary that writes `wa-sidecar.exe` into its state dir (`supervisor.ts:43-67`)? SmartScreen may flag the unsigned binary. Code signing is out of scope but the flagging is not.
9. Is `%LOCALAPPDATA%` writable in the locked-down enterprise environments the product might target?
10. Does the named-pipe alternative turn out to be simpler in practice? Only worth revisiting if the loopback TCP auth story proves harder than expected, and the answer will not be known until someone has both implementations.

## 10. Phased plan, smallest shippable slice first

Each step is one PR-sized change and lands green on macOS and Linux before the next.

**Slice 0: make the path layer platform-aware (no behaviour change on unix).**
PR 1: `hub/src/cli/paths.ts` and `hub/src/daemon/main.ts` gain a Windows branch for the state dir (`%LOCALAPPDATA%\wa`), config dir (`%APPDATA%\wa`), runtime dir and per-user runtime subdirectory. `sidecar/internal/sidecar/server.go` mirrors the same mapping. Tests: new cases in `hub/test/cli/cli.test.ts` that assert the Windows paths with the environment variables set, run on any platform.
PR 2: the uid problem. `uid()` is no longer used for identity on Windows; the runtime dir is keyed on the user name. The `wa-0` and `wa--1` outcomes disappear.

**Slice 1: the smallest shippable slice: a Windows binary that starts and answers `status`.**
PR 3: introduce `TcpTransport` in `hub/src/daemon/transport.ts` implementing the existing `Transport` interface, plus `TcpClient` in `hub/src/cli/hubclient.ts`. Selected by platform at the one wiring site, `hub/src/daemon/main.ts:64`. The address file `<stateDir>/hub.addr` holds the port and the transport token. `WA_SOCKET` keeps working on unix; add `WA_HUB_ADDR` for an explicit override.
PR 4: the same for the client side of the hub: `hub/src/cli/daemon.ts` probe, `hub/src/cli/sidecar.ts`, `hub/src/tui/connection.ts`, `hub/src/cli/main.ts`, `hub/src/cli/mcp.ts`. On unix nothing changes; on Windows they read the address file.
PR 5: `windows-latest` CI job that builds `wa.exe` natively (scriptc from its win32 release asset, zig 0.14.1, the win32 runtime pack), runs `go test ./...` and `go vet ./...` for the Windows target, and runs a smoke script that starts the daemon, calls `wa daemon status`, and stops it. This PR is the gate for everything after it.

**Slice 2: the sidecar over TCP.**
PR 6: the Go sidecar gains a TCP listener mode: `--listen tcp` or an address file, publishing the port; the stale-socket hijack probe (`server.go:194-200`) becomes a "is something already listening on this port" probe.
PR 7: sidecar transport token. The sidecar has no auth today (`server.go:316-348`); on Windows the address file's token must be checked on connect. Keep the unix path's behaviour unchanged.
PR 8: `hub/src/sidecar/supervisor.ts` spawns the sidecar and reads the address file rather than assuming a socket path; `hub/src/adapters/wa-sidecar.ts` dials TCP on Windows.

**Slice 3: process and lifecycle on Windows.**
PR 9: `processCommand` / `processExecutable` need a Windows implementation. ToolHelp32 for the command line and the image path, so `looksLikeWaDaemon` keeps its contract ("never signal a foreign pid"). This is a correctness fix, not a nicety: without it `wa daemon stop` is a silent no-op.
PR 10: `wa daemon stop` on Windows. Since SIGTERM is not catchable, the stop command should send a shutdown request over the transport and escalate to `taskkill /PID <pid> /T /F` after a timeout. The pid-file staleness rule stays.
PR 11: the doctor's POSIX mode checks (`doctor.ts:105-123`) get a Windows branch that inspects the ACL, or reports "not applicable".
PR 12: the daemon's own shutdown handler. The current `SIGINT`/`SIGTERM` handlers never fire on Windows; add a transport-level shutdown request.

**Slice 4: release and install.**
PR 13: the `windows-latest` build job publishes `wa-<version>-windows-x64.zip` containing `wa.exe`, plus its `.sha256`; update the asset counts in `.github/workflows/release.yml:284-323` (5 binaries becomes 6, and the packaging step must zip for the Windows asset).
PR 14: replace the `windows-note` job (`.github/workflows/release.yml:250-266`) with a Windows job; update `docs/INSTALL.md:16` and `docs/RELEASE.md:28`.
PR 15: a native `install.ps1` (checksum verification, `%LOCALAPPDATA%\Programs\wa`, PATH advice). Keep the WSL2 installer as `install-wsl.ps1` or a documented flag, since it still serves some users.
PR 16: the TUI on Windows. Windows Terminal with conpty, clipboard, and the `wa` TUI's key handling. This is where the surprises will be.

**Slice 5: pairing and the rest.** Not in the slices above on purpose: pairing needs a live WhatsApp session, which the project forbids in any automated check. It is the first thing a human does on a real Windows box, and it is where the remaining unknowns surface.

## 11. What breaks on macOS and Linux

Nothing, if the rules below are held:

- The unix socket path and the `UnixSocketTransport` stay the default on darwin and linux. The transport selection is `process.platform === "win32"`, never "use TCP if it is available".
- The `Transport` interface is not widened. `listen(path)` becomes `listen(endpoint)` at most, and the endpoint type stays opaque to the callers. The `Transport` interface is the seam the project already documents (`hub/src/daemon/transport.ts:1-2`), so a second implementation is an addition, not a refactor of the clients.
- The `WA_SOCKET` and `WA_SIDECAR_SOCKET` environment variables keep their meaning on unix. `hub/test/cli/child-process.ts`, `hub/test/cli/daemon.test.ts` and `hub/test/cli/mcp.test.ts` rely on them to isolate tests; changing their meaning on unix would silently break the isolation guarantee of the whole suite.
- The unix socket's filesystem permissions remain the access control on unix. The transport token is a Windows addition, not a replacement; on unix it can be absent or ignored.
- `sidecar/internal/sidecar/server.go:194-200`'s "refuse to hijack a live socket" rule keeps its current shape on unix. The TCP equivalent must have the same property on Windows, otherwise two sidecars can share a port.
- Every change in slices 0 to 3 is expected to leave the existing hub suite green on macOS and Linux unchanged. A diff that touches the unix path's semantics needs its own PR, not a footnote in a Windows PR.

## 12. Method and honesty statement

What was done: read the source, cross-compiled the Go sidecar and the whole hub for Windows, parsed the PE import table, ran scriptc's static coverage for the Windows target, and read mise's asset matcher to confirm the naming rules.

What was not done: the produced `wa.exe` was never executed. There is no Windows host and no wine on this machine. Every behavioural claim about Windows in this memo is derived from the source, from the Node and Go platform documentation, and from the compiled binary's import table; it is not measured. The line numbers cited were read from the files in this worktree at commit `f27ccd7` on branch `espetro/windows-feasibility`.

No product code was changed. No commit, tag, push or release was made. All build outputs are under `/tmp`.
