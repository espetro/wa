#!/usr/bin/env bash
# Build wa as a single native binary:
#   1. Cross-compile the Go whatsmeow sidecar for the target (CGO_ENABLED=0).
#   2. Gzip + base64 it into hub/src/sidecar/payload.ts via scripts/embed-sidecar.mjs.
#   3. Compile hub/src/cli/main.ts with scriptc.
#
# Usage:
#   scripts/build.sh [--target <scriptc-target>] [--goos <os>] [--goarch <arch>] [-o <out>]
#
# Examples:
#   scripts/build.sh                                   # host binary -> dist/wa
#   scripts/build.sh --goos linux --goarch amd64 -o dist/wa-linux-x64
#   scripts/build.sh --target arm64-apple-macosx14.0.0 --goos darwin --goarch arm64 -o dist/wa-darwin-arm64
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SCRIPTC="${SCRIPTC:-scriptc}"
SCRIPTC_VERSION="${SCRIPTC_VERSION:-0.6.0}"
OUT="dist/wa"
TARGET=""
STATIC=0
GOOS="$(go env GOHOSTOS)"
GOARCH="$(go env GOHOSTARCH)"
# The version is baked into both artifacts: the Go sidecar through -ldflags and
# the TypeScript hub through scriptc's --define, so a shipped binary reports
# its own version instead of "dev".
#
# A local build is not a release: outside CI it gets a -dev-<utc timestamp>
# suffix so `wa version` tells it apart from a binary cut from a tag. CI
# builds keep the VERSION file verbatim because the baked-version job
# asserts the binary reports exactly that; the release workflow always sets
# WA_VERSION from the tag.
DEFAULT_VERSION="$(cat "$ROOT/VERSION" 2>/dev/null || true)"
if [ -z "${WA_VERSION:-}" ] && [ -z "${GITHUB_ACTIONS:-}" ] && [ -n "$DEFAULT_VERSION" ]; then
  DEFAULT_VERSION="${DEFAULT_VERSION}-dev-$(date -u +%Y%m%d-%H%M%S)"
fi
VERSION="${WA_VERSION:-${DEFAULT_VERSION:-0.1.0-dev}}"

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --goos) GOOS="$2"; shift 2 ;;
    --goarch) GOARCH="$2"; shift 2 ;;
    --static) STATIC=1; shift ;;
    -o|--out) OUT="$2"; shift 2 ;;
    *) echo "unknown flag: $1" >&2; exit 2 ;;
  esac
done

case "$GOARCH" in
  x86_64) GOARCH=amd64 ;;
  aarch64) GOARCH=arm64 ;;
esac

if [ -z "$TARGET" ]; then
  case "$GOOS-$GOARCH" in
    darwin-arm64) TARGET="arm64-apple-macosx14.0.0" ;;
    darwin-amd64) TARGET="x86_64-apple-macosx14.0.0" ;;
    linux-amd64) TARGET="x86_64-unknown-linux-gnu" ;;
    linux-arm64) TARGET="aarch64-unknown-linux-gnu" ;;
    # The Windows runtime pack is built for the MSVC triple, and scriptc
    # picks the pack by the triple it is asked for. A gnu triple has no
    # pack, so the whole npm tree is islanded and the build fails with
    # SC1090 at the import sites.
    windows-amd64) TARGET="x86_64-pc-windows-msvc" ;;
  esac
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> building Go sidecar ($GOOS/$GOARCH)"
SIDECAR_BIN="$WORK/wa-sidecar"
if [ "$GOOS" = "windows" ]; then SIDECAR_BIN="$SIDECAR_BIN.exe"; fi
CGO_ENABLED=0 GOOS="$GOOS" GOARCH="$GOARCH" \
  go -C sidecar build -trimpath -ldflags="-s -w -X github.com/espetro/wa/sidecar/internal/sidecar.Version=$VERSION" \
  -o "$SIDECAR_BIN" ./cmd/wa-sidecar

echo "==> embedding sidecar payload"
node "$ROOT/scripts/embed-sidecar.mjs" "$SIDECAR_BIN" "$ROOT/hub/src/sidecar/payload.ts"

mkdir -p "$(dirname "$OUT")"
echo "==> compiling wa with scriptc $SCRIPTC_VERSION (target: ${TARGET:-host})"
ARGS=(build hub/src/cli/main.ts -o "$OUT" --no-keep-llvm "--define=process.env.WA_VERSION=\"$VERSION\"")
if [ "$STATIC" = "1" ]; then ARGS+=(--static); fi
if [ -n "$TARGET" ]; then
  SCRIPTC_TARGET="$TARGET" "$SCRIPTC" "${ARGS[@]}"
else
  "$SCRIPTC" "${ARGS[@]}"
fi
chmod +x "$OUT"
echo "==> built $OUT"
