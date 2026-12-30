# Cutting a release

Releases are built by `.github/workflows/release.yml` when a `v*` tag is pushed. The tag must resolve on `main`; the workflow refuses anything else before it builds a single binary.

## Before tagging

1. Make sure CI is green on `main`.
2. Update `CHANGELOG.md` with the release version and date, set the `VERSION` file at the root of the repository to that version, and check that `README.md`, `docs/INSTALL.md`, and `install.sh` / `install.ps1` default versions match the release.
3. Merge the release branch into `main` (fast-forward).
4. Tag the commit on `main` and push the tag:

```sh
git tag v0.1.0
git push origin v0.1.0
```

`WA_VERSION` is stamped into the embedded Go sidecar at build time, and the `wa` CLI reports it with `wa version`, which prints `wa <version>`. The flag `--version` does not exist; the version is a subcommand.

## What the workflow does

1. `gate`: checks with `gh api repos/<owner>/<repo>/compare/main...<sha>` that the tag resolves on `main`, that the tag matches the `VERSION` file at the root of the repository, which declares the version of the tree, and that every step of every workflow runs under a shell that can run it (`scripts/check-workflow-shells.mjs`).
2. `linux-binaries`: builds three Linux binaries on `ubuntu-24.04` with pinned Node 24, pnpm 12.16.1, Go 1.26.0, scriptc 0.6.0, and zig 0.14.1:
   - `linux-x64-gnu`
   - `linux-x64-musl` (static)
   - `linux-arm64-gnu`
   The `linux-x64-gnu` and `linux-x64-musl` binaries run `scripts/native-smoke.sh` on the build runner; `linux-arm64-gnu` is format-checked with `file`.
3. `darwin-binaries`: builds `darwin-arm64` natively on a `macos-15` (Apple Silicon) runner and runs `scripts/native-smoke.sh` against it. The `darwin-arm64` asset attached to the release is the exact native binary that passed the smoke battery. macOS is arm64 only: an Intel Mac runs the arm64 binary under Rosetta 2, so a separate Intel build is not shipped.
4. `windows-binaries`: builds `wa.exe` natively on `windows-latest` with pinned Node 24, pnpm 12.16.1, Go 1.26.0, scriptc 0.6.0 and zig 0.16.0, runs `scripts/windows-smoke.sh` against it, and packages it into `wa-<version>-windows-x64.zip`, which has to hold exactly `wa.exe` and nothing else. The job fetches the scriptc runtime pack for the Windows target (`@scriptc/runtime-win32-x64-msvc`) from npm: scriptc only carries the pack for its own platform, and without the pack the whole npm tree is islanded and the build fails with SC1090 at the import sites in the consumer. This job is best-effort and does not gate the release: a release can publish without the Windows archive, and the published set is the assets that exist.
5. `release`: runs once the Linux and macOS build jobs pass.
   - Confirms exactly four `wa-<version>-<target>` binaries were produced.
   - Packages each binary into `wa-<version>-<target>.tar.gz` containing a single `wa` file stored with mode `0755` (`scripts/package-release-assets.sh`). The raw binaries stay in `dist/` and are never attached.
   - Stages the published assets in `release/`: the four tarballs, the Windows zip when the best-effort Windows job produced one, and a `SHA256SUMS` manifest that covers exactly the archives that exist. The installers live in the repo and are not published assets, so they are not staged. The job asserts the staged set is exactly those files and verifies `SHA256SUMS` with `sha256sum -c`.
   - Asserts every tarball stores an executable `wa` (`scripts/verify-release-tarball.sh`), and extracts and runs the two `linux-x64` tarballs on the runner. The `darwin-arm64` tarball is packaged and run on the `macos-15` runner, because that is the only place the darwin binary can execute.
   - Validates the repo's own `install.sh` with `sh -n`, `shellcheck`, and a local HTTP fixture served from `release/` (`--download-only`, re-verification of the downloaded archive against `SHA256SUMS`, plus rejection of an invalid `--libc`). The installer is not attached to the release, so the fixture is what proves the published bytes are the reviewed ones.
   - Attaches `SHA256SUMS`, the four `wa-*.tar.gz` tarballs and `wa-<version>-windows-x64.zip` to the GitHub Release using `GITHUB_TOKEN`. No raw binary, no per-asset `.sha256` file and no installer is published.

The `ci` workflow also runs a `baked version matches the declared version` job on every pull request and on every push to the release branches. It builds the linux-x64 binary the way a developer builds it, without `WA_VERSION`, so the version comes from the `VERSION` file at the root, and it asserts that `wa version` prints exactly `wa <that version>`. The release workflow asserts the same thing with the same script (`scripts/assert-baked-version.sh`), against the tag. One script, one comparison, in both places.

The `ci` workflow also runs an `installers` job on every push, not only on tags. It serves a fixture release over local HTTP and exercises all three installers against it: `install.sh` download-only, full install, musl asset selection, the resolution of `latest` into a concrete version (and the refusal when it cannot be resolved), and rejection of a tampered archive, plus a PowerShell syntax parse of `install.ps1` and `install-wsl.ps1`, the download-and-verify path of the WSL2 one under `pwsh`, and the same `latest` resolution for both PowerShell installers. The `latest` resolution reads the GitHub API, and the job points it at the fixture server through `--latest-api-url` and `-LatestApiUrl`, so it runs offline.

The `ci` workflow also runs a `release-packaging` job on every push. It packages a fixture release with `scripts/package-release-assets.sh`, asserts the staged set is exactly the six published assets with a `SHA256SUMS` manifest over the five archives, asserts every tarball stores an executable `wa`, proves the gate rejects a tarball that stores `wa` with mode `0644`, and checks the mise install path end to end with a real `mise` binary against a served fixture.

The `ci` workflow also runs the native Windows installer against a local fixture on `windows-latest`: it builds the release archive from the binary that just passed the smoke battery, serves it over local HTTP, installs it, runs the installed `wa.exe`, and proves a corrupted archive is refused and not installed.

A tag with a hyphen (like `v0.1.0-beta.1`) is published as a prerelease so it does not become the `latest` download used by the installers.

## Installer and mise contract

The release asset names are part of the public interface:

- `install.sh` downloads `wa-<version>-<os>-<arch>[-<libc>].tar.gz` and verifies it against the `SHA256SUMS` manifest published with the release.
- `install.ps1` downloads `wa-<version>-windows-x64.zip` and verifies it with `Get-FileHash` against the same manifest. The archive has to hold exactly `wa.exe`.
- `install-wsl.ps1` downloads `wa-<version>-linux-x64-musl.tar.gz` on x64 WSL2, or `wa-<version>-linux-arm64-gnu.tar.gz` on ARM64 WSL2, and verifies it with `Get-FileHash`.
- `mise use -g github:espetro/wa@<version>` discovers releases through the GitHub API and selects the matching `wa-<version>-<target>.tar.gz` asset for the host OS, architecture, and libc. macOS selects `darwin-arm64` on both Apple Silicon and Intel, because macOS is arm64 only.

Renaming an asset or changing the archive layout (each tarball must extract to a bare `wa` binary, the Windows zip to exactly `wa.exe`) breaks the install paths that depend on it.

The stored mode is part of that contract. `install.sh` runs `chmod 0755` on the extracted file, but mise extracts the archive as it is stored and does not add the executable bit, so every tarball has to store `wa` with mode `0755`. A `0644` entry is the defect v0.1.0 shipped: `mise use -g github:espetro/wa@0.1.0` installed a file that could not be executed. `scripts/verify-release-tarball.sh` is the gate that fails on it.

## Local dry run

```sh
WA_TARGET=x86_64-unknown-linux-gnu GOOS=linux GOARCH=amd64 WA_OUT=dist/wa-linux-x64-gnu pnpm -C hub build:native
WA_TARGET=x86_64-unknown-linux-musl GOOS=linux GOARCH=amd64 WA_STATIC=1 WA_OUT=dist/wa-linux-x64-musl pnpm -C hub build:native
WA_TARGET=aarch64-unknown-linux-gnu GOOS=linux GOARCH=arm64 WA_OUT=dist/wa-linux-arm64-gnu pnpm -C hub build:native
WA_TARGET=arm64-apple-macosx14.0.0 GOOS=darwin GOARCH=arm64 WA_OUT=dist/wa-darwin-arm64 pnpm -C hub build:native
```

On macOS, run `bash scripts/native-smoke.sh ./dist/wa-darwin-arm64` to exercise the binary you just built. Before pushing a release branch, also run `node scripts/release-diagnostics.mjs` and `node scripts/scriptc-gate.mjs`; both fail on compiler warnings (SC6001/SC6014), type-boundary copy regressions, key-order drift, untruthful capabilities, unsafe daemon PID handling, or compiled TUI divergence from the Node oracle.

To test `install.sh` against staged artifacts without publishing, serve the staged `release/` directory (the tarballs plus `SHA256SUMS`) over local HTTP and pass `--base-url http://127.0.0.1:<port> --download-only --install-dir <tmp>`.

## What is not shipped

Only x64 is built for Windows. Windows on ARM runs the x64 binary through emulation, and that path is not tested. The Windows TUI has not been run on a Windows console, and no test pairs a phone on Windows.

## The platform builds gate the release

The Linux and macOS builds gate a release: a binary that fails its native smoke battery never reaches the GitHub Release. The Windows job runs on `windows-latest` and builds the binary natively, so the archive the release ships is the exact binary the smoke script proved, but it is best-effort and does not gate: the Windows port is a port in progress and its blocker is a scriptc lowering limitation on the Windows target, not a defect in this tree.

macOS is arm64 only. An Intel Mac runs the arm64 binary under Rosetta 2, so there is no separate Intel build to ship or to keep working.

Windows on ARM is still not built. Windows on ARM runs the x64 binary through emulation, and that path is not tested.
