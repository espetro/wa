# Installing wa

## What ships

Each release publishes one native executable per platform. The Go whatsmeow sidecar is embedded in it, so there is no second file to install and no runtime dependency on Node.

| Platform | Asset | Notes |
|---|---|---|
| macOS arm64 | `wa-<version>-darwin-arm64` | Runs on Apple Silicon. |
| macOS x64 | `wa-<version>-darwin-x64` | Intel Macs. |
| Linux x64 | `wa-<version>-linux-x64-gnu` | Needs glibc 2.34 or newer. |
| Linux x64 | `wa-<version>-linux-x64-musl` | Statically linked. No libc needed. |
| Linux arm64 | `wa-<version>-linux-arm64-gnu` | Needs glibc 2.34 or newer. |
| Windows | none | Run wa under WSL2 with the linux-x64-musl build. |

Windows has no native binary in v0.1.0. The hub and the sidecar talk over unix sockets, and scriptc maps those to named pipes on Windows, which the transport does not implement yet. WSL2 gives you a real Linux environment, and the musl build is static, so it needs nothing from the host beyond the kernel.

## Verify the download

Every release carries `SHA256SUMS` and a `.sha256` file per asset.

```
sha256sum --check --ignore-missing SHA256SUMS
```

## Install

```
install -m 0755 wa-0.1.0-linux-x64-musl ~/.local/bin/wa
```

macOS:

```
install -m 0755 wa-0.1.0-darwin-arm64 ~/.local/bin/wa
```

Put `~/.local/bin` on your `PATH`.

## First run

Pair-code mode (preferred) requires your phone number in E.164 format:

```
wa pair --phone +15550000001
```

Type the 8-character code WhatsApp shows you under Linked devices -> Link with phone number. To link by QR code instead:

```
wa pair --qr
```

`wa pair --qr` renders the QR code in the terminal (half-block characters on a TTY, plain ASCII when piped) and refreshes it as WhatsApp rotates it. Scan it from WhatsApp -> Linked devices -> Link a device.

If a session already exists, `wa pair` refuses to overwrite it unless you pass `--force`. With `--force`, the old `session.db` is backed up and moved aside before pairing; if pairing fails before writing a new session, the old session is restored.

After the link, `wa tui` starts the hub and the sidecar by itself.

## Building from source

You need Go, Node 24, pnpm, and scriptc 0.5.2. No Python is required.

```
git clone https://github.com/espetro/wa
cd wa
cd hub && pnpm install --frozen-lockfile && cd ..
scripts/build.sh
```

The build cross-compiles the Go sidecar with `CGO_ENABLED=0`, gzips and base64-encodes it into `hub/src/sidecar/payload.ts` via `scripts/embed-sidecar.mjs`, then compiles the TypeScript entry point with scriptc. The result lands in `dist/wa`.

Cross-compiling from Linux:

```
scripts/build.sh --target x86_64-unknown-linux-gnu --goos linux --goarch amd64 -o dist/wa-linux-x64-gnu
scripts/build.sh --target x86_64-unknown-linux-musl --goos linux --goarch amd64 --static -o dist/wa-linux-x64-musl
scripts/build.sh --target aarch64-unknown-linux-gnu --goos linux --goarch arm64 -o dist/wa-linux-arm64-gnu
```

A cross-target build needs the matching scriptc runtime pack (`@scriptc/runtime-<target>` on npm, where `<target>` is the scriptc target triple such as `linux-x64-gnu`, `linux-x64-musl`, or `linux-arm64-gnu`). Unpack its `package/` directory and point `SCRIPTC_RUNTIME_PACK` at it:

```
curl -fsSL -o pack.tgz https://registry.npmjs.org/@scriptc/runtime-linux-x64-gnu/-/runtime-linux-x64-gnu-0.5.2.tgz
tar -xzf pack.tgz
SCRIPTC_RUNTIME_PACK="$PWD/package" scripts/build.sh --target x86_64-unknown-linux-gnu --goos linux --goarch amd64 -o dist/wa-linux-x64-gnu
```

## What the binary writes

| Path | Contents |
|---|---|
| Session DB | Device keys and the whatsmeow session: `~/Library/Application Support/wa/session.db` on macOS, else `$XDG_STATE_HOME/wa/session.db` (default `~/.local/state/wa/session.db`) |
| Metadata DB | `session.db_meta.db` next to the session DB |
| `$XDG_STATE_HOME/wa/bin/<sha16>/wa-sidecar` | The sidecar, extracted and checksum-verified (first 16 hex chars of its SHA-256) |
| `$XDG_STATE_HOME/wa/human.token` | The human profile token, mode 0600 |
| `$XDG_STATE_HOME/wa/audit.jsonl` | Request metadata, never message bodies |
| `$XDG_STATE_HOME/wa/backups/` | Up to three `session.db` backups made after pairing, mode 0600 |
| `$XDG_CONFIG_HOME/wa/profiles.json` | Agent permission profiles (default `~/.config/wa/profiles.json`) |
| `$XDG_RUNTIME_DIR/wa/` | The hub and sidecar sockets (else `$TMPDIR/wa-<uid>/`) |

Note that on macOS only the session DB defaults to `~/Library/Application Support/wa`; tokens, audit logs, backups, and the extracted sidecar still live under `$XDG_STATE_HOME/wa` (default `~/.local/state/wa`).

## Upgrading

Replace the binary and restart the hub:

```
wa daemon stop
install -m 0755 wa-<new-version>-linux-x64-musl ~/.local/bin/wa
wa daemon start
```

The session database carries over. The extracted sidecar is keyed by its own SHA-256, so a new binary writes to a new directory and the old copy is left behind. Remove `~/.local/state/wa/bin/` to clean up.

## Rolling back

```
wa daemon stop
install -m 0755 wa-<old-version>-linux-x64-musl ~/.local/bin/wa
wa daemon start
```

The session database is compatible across these versions. If a rollback needs the old session, the copies under `$XDG_STATE_HOME/wa/backups/` are kept (the last three, mode 0600).
