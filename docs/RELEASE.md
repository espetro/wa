# Cutting a release

Releases are built by `.github/workflows/release.yml` when a `v*` tag is pushed. The tag must resolve on `main`; the workflow refuses anything else before it builds a single binary.

## Before tagging

1. Make sure CI is green on `main`.
2. Update the version if anything reads it (`WA_VERSION` is stamped into the sidecar at build time).
3. Merge the release branch into `main`.
4. Tag the commit on `main`:

```
git tag v0.1.0
git push origin v0.1.0
```

## What the workflow does

1. `gate`: checks that the tag is on `main`.
2. `linux-binaries`: builds three Linux binaries on Ubuntu with pinned Node 24, pnpm 12.16.1, Go 1.26.0, scriptc 0.5.2, and zig 0.14.1:
   - `linux-x64-gnu`
   - `linux-x64-musl` (static)
   - `linux-arm64-gnu`
   The `linux-x64-gnu` and `linux-x64-musl` binaries are exercised with `scripts/native-smoke.sh` on the build runner.
3. `darwin-binaries`: builds `darwin-arm64` natively on a `macos-14` (Apple Silicon) runner, runs `scripts/native-smoke.sh` against it, and cross-compiles `darwin-x64` (Intel) from the same runner with a `file` format check. A Mach-O that passes `file` but crashes on launch fails the release, and the `darwin-arm64` asset attached to the release is the exact native binary that passed the smoke battery.
4. `release`: verifies the SHA-256 checksums and attaches the binaries, tarballs, and `SHA256SUMS` to the GitHub Release using `GITHUB_TOKEN`.

A tag with a hyphen (like `v0.1.0-beta.1`) is published as a prerelease.

## Local dry run

```
scripts/build.sh --target x86_64-unknown-linux-gnu --goos linux --goarch amd64 -o dist/wa-linux-x64-gnu
scripts/build.sh --target x86_64-unknown-linux-musl --goos linux --goarch amd64 --static -o dist/wa-linux-x64-musl
scripts/build.sh --target aarch64-unknown-linux-gnu --goos linux --goarch arm64 -o dist/wa-linux-arm64-gnu
scripts/build.sh --target arm64-apple-macosx14.0.0 --goos darwin --goarch arm64 -o dist/wa-darwin-arm64
scripts/build.sh --target x86_64-apple-macosx14.0.0 --goos darwin --goarch amd64 -o dist/wa-darwin-x64
```

On macOS, run `bash scripts/native-smoke.sh ./dist/wa-darwin-arm64` to exercise the binary you just built.

## What is not shipped

Windows has no native binary in v0.1.0. The hub and the sidecar use unix sockets, and the Windows transport is not implemented. Windows users run wa under WSL2 with the static `linux-x64-musl` build.
