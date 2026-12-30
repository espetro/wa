# Installing wa

## What ships

Each release publishes one native executable per platform with the Go `whatsmeow` sidecar embedded inside it. There is no second file to install and no runtime dependency on Node or Go.

| Platform | Asset | Notes |
|---|---|---|
| macOS arm64 | `wa-<version>-darwin-arm64.tar.gz` | Apple Silicon. Built and smoke-tested on `macos-15`. Intel Macs run this binary under Rosetta 2. |
| Linux x64 | `wa-<version>-linux-x64-gnu.tar.gz` | Needs glibc 2.34 or newer. Smoke-tested on Ubuntu. |
| Linux x64 | `wa-<version>-linux-x64-musl.tar.gz` | Statically linked. Runs on Alpine and WSL2. Smoke-tested on Ubuntu. |
| Linux arm64 | `wa-<version>-linux-arm64-gnu.tar.gz` | Needs glibc 2.34 or newer. Cross-compiled and format-checked. |
| Windows x64 | `wa-<version>-windows-x64.zip` | Native. The zip holds exactly `wa.exe`. Built and smoke-tested on `windows-latest`. |

Windows has a native binary: `wa.exe` is built on `windows-latest` and the archive that ships holds exactly that file. The hub and the Go sidecar speak the same loopback TCP transport on every platform, so there is no Windows-only socket to implement; see [WINDOWS.md](WINDOWS.md). The WSL2 path still works: `install-wsl.ps1` installs the static `linux-x64-musl` build inside a WSL2 distribution.

Every binary is published as an archive only: a `.tar.gz` holding a single `wa` file for macOS and Linux, and a `.zip` holding a single `wa.exe` for Windows. The raw binaries are build artifacts and are never attached to the release; the archive holds the same bytes. The installers use those archives.

## Install with `install.sh` (macOS and Linux)

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/wa/main/install.sh | sh
```

Options:

| Flag | Default | Purpose |
|---|---|---|
| `-v`, `--version <ver>` | `0.6.1` (or `WA_VERSION`) | Release version without the leading `v`, or `latest`. |
| `-d`, `--install-dir <dir>` | `~/.local/bin` (or `WA_INSTALL_DIR`) | Where to write the `wa` binary. Must be writable by you; `sudo` is never used. |
| `--base-url <url>` | `https://github.com/espetro/wa/releases/download/v<ver>` (or `WA_BASE_URL`) | Mirror or local fixture URL. |
| `--libc gnu\|musl` | Auto-detected (or `WA_LIBC`) | Linux libc selection. `linux-arm64` has no musl build. |
| `--latest-api-url <url>` | `https://api.github.com/repos/espetro/wa/releases/latest` (or `WA_LATEST_API_URL`) | Where the latest release is looked up when the version is `latest`. |
| `--download-only` | off | Download and verify the archive, save it, and exit without installing. |

`latest` is resolved through the GitHub API before anything is downloaded, because the asset name holds the version and no release publishes a `wa-latest-...` archive. When the version cannot be resolved the installer says so and tells you to pin one, rather than failing later with a bare download error.

To install a pinned version non-interactively:

```sh
curl -fsSL https://raw.githubusercontent.com/espetro/wa/v0.6.2/install.sh | sh -s -- --version 0.6.1
```

The installer downloads the release `SHA256SUMS` manifest and verifies the archive against it using `sha256sum`, `shasum`, or `openssl`, extracts `wa`, runs `WA_AUTOSTART=0 wa --help` to confirm the binary executes on the host, and atomically moves it into place. If `~/.local/bin` is not on your `PATH`, the script prints the `export PATH=...` line to add to your shell profile.

## Install with mise

```sh
mise use -g github:espetro/wa@0.6.2
```

mise queries the GitHub release for `espetro/wa`, selects the matching archive for your OS and architecture, verifies the release digest, extracts `wa`, and links it into your global mise shims. mise extracts the archive exactly as it is stored, so every release archive stores `wa` with the executable bit set and the binary mise installs runs as it is. Use `mise ls-remote github:espetro/wa` to list published versions.

## Install on Windows with `install.ps1` (native)

From a PowerShell window:

```powershell
irm https://raw.githubusercontent.com/espetro/wa/main/install.ps1 | iex
```

Parameters:

| Parameter | Default | Purpose |
|---|---|---|
| `-Version <ver>` | `0.6.1` (or `WA_VERSION`) | Release version without the leading `v`, or `latest`. |
| `-InstallDir <dir>` | `%LOCALAPPDATA%\Programs\wa` (or `WA_INSTALL_DIR`) | Where `wa.exe` is written. |
| `-BaseUrl <url>` | GitHub release URL (or `WA_BASE_URL`) | Mirror or local fixture URL. |
| `-LatestApiUrl <url>` | `https://api.github.com/repos/espetro/wa/releases/latest` (or `WA_LATEST_API_URL`) | Where the latest release is looked up when the version is `latest`. |
| `-Asset <name>` | `wa-<version>-windows-x64.zip` | Override the release asset name. |
| `-DownloadOnly` | off | Download and verify the archive without installing it. |
| `-OutDir <dir>` | Current directory | Where `-DownloadOnly` saves the verified archive. |
| `-AddPath` | off | Add the install directory to the user `PATH` without asking. |
| `-NoPath` | off | Never touch the user `PATH`. |

The script downloads `wa-<version>-windows-x64.zip`, verifies its SHA-256 against the release `SHA256SUMS` manifest with `Get-FileHash`, checks that the archive holds exactly `wa.exe`, installs it into `%LOCALAPPDATA%\Programs\wa`, prints where wa keeps its state (`%LOCALAPPDATA%\wa`) and offers to put the install directory on your user `PATH`. It never uses `sudo` and never writes outside your profile. `latest` is resolved through the GitHub API before the download, the same way `install.sh` does it, because the asset name holds the version.

## Install on Windows with `install-wsl.ps1` (WSL2)

This is the WSL2 path: it installs the Linux build inside a WSL2 distribution, for the setups that cannot run the native binary yet.

```powershell
irm https://raw.githubusercontent.com/espetro/wa/main/install-wsl.ps1 | iex
```

Parameters:

| Parameter | Default | Purpose |
|---|---|---|
| `-Version <ver>` | `0.6.1` (or `WA_VERSION`) | Release version without the leading `v`, or `latest`. |
| `-InstallDir <dir>` | `$HOME/.local/bin` inside WSL2 (or `WA_INSTALL_DIR`) | Linux destination directory inside WSL2. |
| `-Distro <name>` | Default WSL distribution | Which WSL2 distribution to install into. |
| `-BaseUrl <url>` | GitHub release URL (or `WA_BASE_URL`) | Mirror or local fixture URL. |
| `-LatestApiUrl <url>` | `https://api.github.com/repos/espetro/wa/releases/latest` (or `WA_LATEST_API_URL`) | Where the latest release is looked up when the version is `latest`. |
| `-Asset <name>` | Auto-detected from WSL `uname -m` | Override the release asset name. |
| `-DownloadOnly` | off | Download and verify the tarball on Windows without touching WSL2. |
| `-OutDir <dir>` | Current directory | Where `-DownloadOnly` saves the verified archive. |

The script checks that `wsl.exe` and a ready Linux distribution exist, maps the downloaded tarball into WSL2 with `wslpath`, verifies its SHA-256 with `Get-FileHash`, extracts `wa` into the distribution's home directory (`$HOME/.local/bin` by default, resolved from WSL itself), and checks `WA_AUTOSTART=0 wa --help`. If WSL2 is not installed, run `wsl --install -d Ubuntu` from an elevated PowerShell window, restart if prompted, open Ubuntu once to create your user, and re-run the script. Run `wa` from inside your WSL2 shell (`wsl -d Ubuntu`). `latest` is resolved through the GitHub API before the download, the same way `install.sh` does it, because the asset name holds the version.

## Manual install and checksum verification

Every release carries one `SHA256SUMS` manifest covering the published archives: the four tarballs, and the Windows zip when the best-effort Windows job produced one. There is no per-asset `.sha256` file: the manifest is the only checksum artifact.

```sh
curl -fsSLO https://github.com/espetro/wa/releases/download/v0.6.2/wa-0.6.1-linux-x64-musl.tar.gz
curl -fsSLO https://github.com/espetro/wa/releases/download/v0.6.2/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
tar -xzf wa-0.6.1-linux-x64-musl.tar.gz
install -m 0755 wa ~/.local/bin/wa
```

On macOS, use `shasum -a 256 -c --ignore-missing SHA256SUMS` in place of `sha256sum --check --ignore-missing SHA256SUMS`, and replace the asset name with `wa-0.6.1-darwin-arm64.tar.gz`. Make sure `~/.local/bin` is on your `PATH`.

`install -m 0755` sets the mode itself, so a manual install works even if the extracted file lost its executable bit.

## First run

Pair-code mode is preferred and takes your phone number in E.164 format:

```sh
wa pair --phone +15550000001
```

Enter the 8-character code under WhatsApp -> Linked devices -> Link with phone number. To link by QR code instead:

```sh
wa pair --qr
```

`wa pair --qr` renders the QR code in the terminal (half-block characters on a TTY, plain text when piped) and refreshes it as WhatsApp rotates it. Scan it from WhatsApp -> Linked devices -> Link a device.

After the link, `wa pair` polls the sidecar and prints history sync progress (`pair: syncing history (N chats, M messages)`) before writing `onboard.json` and a `session.db` backup. If a session already exists, `wa pair` refuses to overwrite it unless you pass `--force`. With `--force`, the old `session.db` is backed up and moved aside before pairing; if pairing fails before writing a new session, the old session is restored.

Then run `wa tui`. It starts the hub and the embedded sidecar on first use. Initial history sync continues in the background after linking; check `wa status` or `wa sidecar status` for connection state.

## Building from source

You need Go, Node 24, pnpm, and scriptc 0.5.2. No Python is required.

```sh
git clone https://github.com/espetro/wa
cd wa
cd hub && pnpm install --frozen-lockfile && cd ..
pnpm -C hub build:native
install -m 0755 dist/wa ~/.local/bin/wa
```

The build cross-compiles the Go sidecar with `CGO_ENABLED=0`, gzips and base64-encodes it into `hub/src/sidecar/payload.ts` via `scripts/embed-sidecar.mjs`, then compiles the TypeScript entry point with scriptc. The result lands in `dist/wa`.

Cross-compiling from Linux:

```sh
WA_TARGET=x86_64-unknown-linux-gnu GOOS=linux GOARCH=amd64 WA_OUT=dist/wa-linux-x64-gnu pnpm -C hub build:native
WA_TARGET=x86_64-unknown-linux-musl GOOS=linux GOARCH=amd64 WA_STATIC=1 WA_OUT=dist/wa-linux-x64-musl pnpm -C hub build:native
WA_TARGET=aarch64-unknown-linux-gnu GOOS=linux GOARCH=arm64 WA_OUT=dist/wa-linux-arm64-gnu pnpm -C hub build:native
```

A cross-target build needs the matching scriptc runtime pack (`@scriptc/runtime-<target>` on npm, where `<target>` is the scriptc target triple such as `linux-x64-gnu`, `linux-x64-musl`, or `linux-arm64-gnu`). Unpack its `package/` directory and point `SCRIPTC_RUNTIME_PACK` at it:

```sh
curl -fsSL -o pack.tgz https://registry.npmjs.org/@scriptc/runtime-linux-x64-gnu/-/runtime-linux-x64-gnu-0.5.2.tgz
tar -xzf pack.tgz
SCRIPTC_RUNTIME_PACK="$PWD/package" WA_TARGET=x86_64-unknown-linux-gnu GOOS=linux GOARCH=amd64 WA_OUT=dist/wa-linux-x64-gnu pnpm -C hub build:native
```

## What the binary writes

| Path | Contents |
|---|---|
| Session DB | Device keys and the whatsmeow session: `~/Library/Application Support/wa/session.db` on macOS, else `$XDG_STATE_HOME/wa/session.db` (default `~/.local/state/wa/session.db`) |
| Metadata DB | `session.db_meta.db` next to the session DB |
| `$XDG_CACHE_HOME/wa/sidecar/<sha16>/wa-sidecar` | The sidecar, extracted once per machine and checksum-verified (first 16 hex chars of its SHA-256); `~/Library/Caches/wa/sidecar/<sha16>/wa-sidecar` on macOS, `%LOCALAPPDATA%\wa\cache\sidecar\<sha16>\wa-sidecar.exe` on Windows |
| `$XDG_STATE_HOME/wa/<profile>.token` | Profile tokens, including `human.token`, mode 0600 |
| `$XDG_STATE_HOME/wa/audit.jsonl` | Request metadata, never message bodies |
| `$XDG_STATE_HOME/wa/backups/` | Up to three `session.db` backups made after pairing, mode 0600 |
| `$XDG_CONFIG_HOME/wa/profiles.json` | Agent permission profiles (default `~/.config/wa/profiles.json`) |
| `$XDG_STATE_HOME/wa/hub.addr` | The hub endpoint file: the host, the port and the transport token (mode 0600) |
| `$XDG_STATE_HOME/wa/sidecar.addr` | The sidecar endpoint file, same shape |

On macOS only the session DB defaults to `~/Library/Application Support/wa`; tokens, audit logs and backups live under `$XDG_STATE_HOME/wa` (default `~/.local/state/wa`), and the extracted sidecar lives in the per-machine cache (`$XDG_CACHE_HOME/wa`, `~/Library/Caches/wa` on macOS). `WA_HUB_ADDR`, `WA_SIDECAR_ADDR`, `WA_SESSION_DB`, and `WA_SIDECAR_BIN` override these locations. `WA_SOCKET` and `WA_SIDECAR_SOCKET` are still read as aliases for the two endpoint paths: the names are left over from the unix socket days, and the value names an endpoint file.

## Upgrading

Stop the hub, install the new binary (or run the installer / `mise use -g github:espetro/wa@<new-version>`), and start the hub again:

```sh
wa daemon stop
curl -fsSL https://raw.githubusercontent.com/espetro/wa/main/install.sh | sh -s -- --version <new-version>
wa daemon start
```

On Windows the same three steps, from PowerShell:

```powershell
wa daemon stop
irm https://raw.githubusercontent.com/espetro/wa/main/install.ps1 | iex -Version <new-version>
wa daemon start
```

The session database carries over. The extracted sidecar is keyed by its own SHA-256 and shared by every wa profile on the machine, so a new binary writes to a new directory under the cache (`$XDG_CACHE_HOME/wa/sidecar/`, `~/Library/Caches/wa/sidecar/` on macOS) and leaves the old copy alone. Remove old hash directories there to reclaim disk space.

## Rolling back

```sh
wa daemon stop
curl -fsSL https://raw.githubusercontent.com/espetro/wa/v0.6.2/install.sh | sh -s -- --version 0.6.1
wa daemon start
```

The session database is compatible across v0.2.x patch releases. If a rollback needs an earlier session, the last three copies under `$XDG_STATE_HOME/wa/backups/` are kept with mode 0600.
