# Cutting a release

Releases are built by `.github/workflows/release.yml` when a `v*` tag is pushed. The tag must resolve on `main`; the workflow refuses anything else before it builds a single binary.

## Before tagging

1. Make sure CI is green on `main`.
2. Update `CHANGELOG.md` with the release version and date, and check that `README.md`, `docs/INSTALL.md`, and `install.sh` / `install.ps1` default versions match the release.
3. Merge the release branch into `main` (fast-forward).
4. Tag the commit on `main` and push the tag:

```sh
git tag v0.1.0
git push origin v0.1.0
```

`WA_VERSION` is stamped into the embedded Go sidecar at build time. The `wa` CLI itself currently exposes `--help` only, with no `--version` flag.

## What the workflow does

1. `gate`: checks with `gh api repos/<owner>/<repo>/compare/main...<sha>` that the tag resolves on `main`.
2. `linux-binaries`: builds three Linux binaries on `ubuntu-24.04` with pinned Node 24, pnpm 12.16.1, Go 1.26.0, scriptc 0.5.2, and zig 0.14.1:
   - `linux-x64-gnu`
   - `linux-x64-musl` (static)
   - `linux-arm64-gnu`
   The `linux-x64-gnu` and `linux-x64-musl` binaries run `scripts/native-smoke.sh` on the build runner; `linux-arm64-gnu` is format-checked with `file`.
3. `darwin-binaries`: builds `darwin-arm64` natively on a `macos-15` (Apple Silicon) runner and runs `scripts/native-smoke.sh` against it, then cross-compiles `darwin-x64` (Intel) from the same runner with a `file` format check. The `darwin-arm64` asset attached to the release is the exact native binary that passed the smoke battery.
4. `windows-note`: records that v0.1.0 ships no native Windows binary and points Windows users at WSL2.
5. `release`: runs once all build jobs pass:
   - Confirms exactly five `wa-<version>-<target>` binaries were produced.
   - Packages each binary into `wa-<version>-<target>.tar.gz` containing a single `wa` file stored with mode `0755` (`scripts/package-release-assets.sh`). The raw binaries stay in `dist/` and are never attached.
   - Stages exactly eight published assets in `release/`: the five tarballs, a `SHA256SUMS` manifest that covers exactly those five tarballs, `install.sh`, and `install.ps1`. The job asserts the staged set is exactly those eight files and verifies `SHA256SUMS` with `sha256sum -c`.
   - Asserts every tarball stores an executable `wa` (`scripts/verify-release-tarball.sh`), and extracts and runs the two `linux-x64` tarballs on the runner. The `darwin-arm64` tarball is packaged and run on the `macos-15` runner, because that is the only place the darwin binary can execute.
   - Validates the attached `install.sh` and `install.ps1` with `sh -n`, `shellcheck`, and a local HTTP fixture served from `release/` (`--download-only`, re-verification of the downloaded archive against `SHA256SUMS`, plus rejection of an invalid `--libc`).
   - Attaches `SHA256SUMS`, `install.sh`, `install.ps1`, and the five `wa-*.tar.gz` tarballs to the GitHub Release using `GITHUB_TOKEN`. No raw binary and no per-asset `.sha256` file is published.

The `ci` workflow also runs an `installers` job on every push, not only on tags. It serves a fixture release over local HTTP and exercises both installers against it: `install.sh` download-only, full install, musl asset selection, and rejection of a tampered archive, plus a PowerShell syntax parse of `install.ps1` and its download-and-verify path under `pwsh`.

The `ci` workflow also runs a `release-packaging` job on every push. It packages a fixture release with `scripts/package-release-assets.sh`, asserts the staged set is exactly the eight published assets with a `SHA256SUMS` manifest over the five tarballs, asserts every tarball stores an executable `wa`, proves the gate rejects a tarball that stores `wa` with mode `0644`, and checks the mise install path end to end with a real `mise` binary against a served fixture.

A tag with a hyphen (like `v0.1.0-beta.1`) is published as a prerelease so it does not become the `latest` download used by the installers.

## Installer and mise contract

The release asset names are part of the public interface:

- `install.sh` downloads `wa-<version>-<os>-<arch>[-<libc>].tar.gz` and verifies it against the `SHA256SUMS` manifest published with the release.
- `install.ps1` downloads `wa-<version>-linux-x64-musl.tar.gz` on x64 WSL2, or `wa-<version>-linux-arm64-gnu.tar.gz` on ARM64 WSL2, and verifies it with `Get-FileHash`.
- `mise use -g github:espetro/wa@<version>` discovers releases through the GitHub API and selects the matching `wa-<version>-<target>.tar.gz` asset for the host OS, architecture, and libc.

Renaming an asset or changing the tarball layout (each tarball must extract to a bare `wa` binary) breaks all three install paths.

The stored mode is part of that contract. `install.sh` runs `chmod 0755` on the extracted file, but mise extracts the archive as it is stored and does not add the executable bit, so every tarball has to store `wa` with mode `0755`. A `0644` entry is the defect v0.1.0 shipped: `mise use -g github:espetro/wa@0.1.0` installed a file that could not be executed. `scripts/verify-release-tarball.sh` is the gate that fails on it.

## Local dry run

```sh
scripts/build.sh --target x86_64-unknown-linux-gnu --goos linux --goarch amd64 -o dist/wa-linux-x64-gnu
scripts/build.sh --target x86_64-unknown-linux-musl --goos linux --goarch amd64 --static -o dist/wa-linux-x64-musl
scripts/build.sh --target aarch64-unknown-linux-gnu --goos linux --goarch arm64 -o dist/wa-linux-arm64-gnu
scripts/build.sh --target arm64-apple-macosx14.0.0 --goos darwin --goarch arm64 -o dist/wa-darwin-arm64
scripts/build.sh --target x86_64-apple-macosx14.0.0 --goos darwin --goarch amd64 -o dist/wa-darwin-x64
```

On macOS, run `bash scripts/native-smoke.sh ./dist/wa-darwin-arm64` to exercise the binary you just built. Before pushing a release branch, also run `node scripts/release-diagnostics.mjs` and `node scripts/scriptc-gate.mjs`; both fail on compiler warnings (SC6001/SC6014), type-boundary copy regressions, key-order drift, untruthful capabilities, unsafe daemon PID handling, or compiled TUI divergence from the Node oracle.

To test `install.sh` against staged artifacts without publishing, serve the staged `release/` directory (the tarballs plus `SHA256SUMS`) over local HTTP and pass `--base-url http://127.0.0.1:<port> --download-only --install-dir <tmp>`.

## What is not shipped

Windows has no native binary in v0.1.0. The hub and the sidecar use Unix sockets, and the Windows transport is not implemented. Windows users run `wa` under WSL2 with the static `linux-x64-musl` build (or `linux-arm64-gnu` on ARM64).
