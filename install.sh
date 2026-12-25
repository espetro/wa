#!/bin/sh
# Install wa (macOS and Linux) from a GitHub release archive.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/espetro/wa/main/install.sh | sh
#   sh install.sh [--version 0.6.1] [--install-dir ~/.local/bin] [--base-url URL]
#
# The installer verifies the SHA-256 checksum before installing anything and
# never uses sudo. Windows users: run install.ps1 from PowerShell to install
# the native Windows build, or install-wsl.ps1 for the WSL2 path.

set -eu

REPO="espetro/wa"
VERSION="${WA_VERSION:-0.6.1}"
INSTALL_DIR="${WA_INSTALL_DIR:-}"
BASE_URL="${WA_BASE_URL:-}"
LATEST_API_URL="${WA_LATEST_API_URL:-https://api.github.com/repos/$REPO/releases/latest}"
LIBC="${WA_LIBC:-}"
DOWNLOAD_ONLY=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  -v, --version VERSION     Release version without the leading v, or latest
                             (default: 0.6.1)
  -d, --install-dir DIR     Directory for the wa binary (default: ~/.local/bin,
                            or WA_INSTALL_DIR)
      --base-url URL        Release download base URL
                            (default: https://github.com/espetro/wa/releases/download/vVERSION)
      --latest-api-url URL  Where the latest release is looked up when the
                             version is "latest"
                             (default: https://api.github.com/repos/espetro/wa/releases/latest)
      --libc gnu|musl       Override Linux libc detection (or WA_LIBC)
      --download-only       Download and verify the archive, then print its path
  -h, --help                Show this help

Environment:
  WA_VERSION, WA_INSTALL_DIR, WA_BASE_URL, WA_LATEST_API_URL, WA_LIBC
EOF
}

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

# Downloads a URL to a file. The GitHub API wants a User-Agent, so one can
# be passed in.
download() {
  url="$1"
  dest="$2"
  user_agent="${3:-}"
  if command -v curl >/dev/null 2>&1; then
    if [ -n "$user_agent" ]; then
      curl -fsSL --retry 2 -H "User-Agent: $user_agent" -o "$dest" "$url"
    else
      curl -fsSL --retry 2 -o "$dest" "$url"
    fi
  elif command -v wget >/dev/null 2>&1; then
    if [ -n "$user_agent" ]; then
      wget -q --header="User-Agent: $user_agent" -O "$dest" "$url"
    else
      wget -q -O "$dest" "$url"
    fi
  else
    fail "neither curl nor wget is installed"
  fi
}

# The asset name holds the version, so "latest" has to be resolved to a
# concrete version before the archive can be named. The answer lands in
# RESOLVED_VERSION; the installer fails when the version cannot be told.
RESOLVED_VERSION=""
resolve_latest_version() {
  api="$1"
  dir="$(mktemp -d "${TMPDIR:-/tmp}/wa-latest.XXXXXX")" || fail "could not create a temporary directory"
  body="$dir/release.json"
  if ! download "$api" "$body" "wa-installer"; then
    rm -rf "$dir"
    fail "could not reach the latest release at $api; pin a version with --version <version>"
  fi
  tag="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$body" | head -n 1)"
  rm -rf "$dir"
  if [ -z "$tag" ]; then
    fail "the latest release at $api has no tag_name; pin a version with --version <version>"
  fi
  tag="${tag#v}"
  case "$tag" in
    ''|*[!0-9A-Za-z._-]*)
      fail "the latest release at $api has an unusable tag: $tag; pin a version with --version <version>"
      ;;
  esac
  RESOLVED_VERSION="$tag"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -v|--version)
      [ "$#" -ge 2 ] || fail "--version needs a value"
      VERSION="$2"
      shift 2
      ;;
    -d|--install-dir)
      [ "$#" -ge 2 ] || fail "--install-dir needs a value"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --base-url)
      [ "$#" -ge 2 ] || fail "--base-url needs a value"
      BASE_URL="$2"
      shift 2
      ;;
    --latest-api-url)
      [ "$#" -ge 2 ] || fail "--latest-api-url needs a value"
      LATEST_API_URL="$2"
      shift 2
      ;;
    --libc)
      [ "$#" -ge 2 ] || fail "--libc needs a value"
      LIBC="$2"
      shift 2
      ;;
    --download-only)
      DOWNLOAD_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1 (run install.sh --help)"
      ;;
  esac
done

[ -n "${HOME:-}" ] || [ -n "$INSTALL_DIR" ] || fail "HOME is not set; pass --install-dir"
if [ -z "$INSTALL_DIR" ]; then
  INSTALL_DIR="$HOME/.local/bin"
fi
case "$VERSION" in
  v*) VERSION="${VERSION#v}" ;;
esac
if [ "$VERSION" = "latest" ]; then
  # The asset name holds the version, so "latest" has to become a concrete
  # version before the archive can be named. This happens before the base
  # URL is decided, so a mirror serves the same version as the API says.
  resolve_latest_version "$LATEST_API_URL"
  VERSION="$RESOLVED_VERSION"
  say "Resolved latest to $VERSION"
fi
if [ -z "$BASE_URL" ]; then
  BASE_URL="https://github.com/$REPO/releases/download/v$VERSION"
fi
BASE_URL="${BASE_URL%/}"

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *) fail "unsupported operating system: $OS (Windows: run install.ps1 inside PowerShell)" ;;
esac
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *) fail "unsupported architecture: $ARCH" ;;
esac

if [ "$OS" = "linux" ]; then
  if [ -z "$LIBC" ]; then
    if [ -n "$(find /lib /usr/lib -maxdepth 1 -name 'ld-musl-*.so.1' 2>/dev/null | head -n 1)" ] \
      || ldd --version 2>&1 | grep -qi musl; then
      LIBC="musl"
    else
      LIBC="gnu"
    fi
  fi
  case "$LIBC" in
    gnu|musl) ;;
    *) fail "WA_LIBC/--libc must be 'gnu' or 'musl'" ;;
  esac
  if [ "$ARCH" = "arm64" ] && [ "$LIBC" = "musl" ]; then
    fail "v$VERSION has no linux-arm64-musl build; use a glibc distribution or pass --libc gnu"
  fi
  TARGET="$OS-$ARCH-$LIBC"
else
  [ -z "$LIBC" ] || fail "--libc only applies to Linux"
  # macOS ships arm64 only. An Intel Mac runs the arm64 binary under
  # Rosetta 2, so the installer picks the arm64 archive there too.
  if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ]; then
    ARCH="arm64"
  fi
  TARGET="$OS-$ARCH"
fi

ASSET="wa-$VERSION-$TARGET.tar.gz"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wa-install.XXXXXX")" || fail "could not create a temporary directory"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM HUP

sha256_of() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    fail "no SHA-256 tool found (need sha256sum, shasum, or openssl)"
  fi
}

say "Downloading $ASSET from $BASE_URL"
download "$BASE_URL/$ASSET" "$TMP_DIR/$ASSET" || fail "download failed: $BASE_URL/$ASSET"

# The release ships one SHA256SUMS manifest for all the tarballs, so the
# checksum of the asset we downloaded has to be in it.
download "$BASE_URL/SHA256SUMS" "$TMP_DIR/SHA256SUMS" || fail "could not fetch SHA256SUMS from $BASE_URL"
EXPECTED="$(awk -v name="$ASSET" '{n=$2; sub(/^\*/, "", n); if (n == name) {print $1; exit}}' "$TMP_DIR/SHA256SUMS")"
[ -n "$EXPECTED" ] || fail "SHA256SUMS has no entry for $ASSET"
printf '%s' "$EXPECTED" | grep -Eq '^[0-9a-fA-F]{64}$' || fail "invalid checksum format for $ASSET: $EXPECTED"
ACTUAL="$(sha256_of "$TMP_DIR/$ASSET")"
if [ "$(printf '%s' "$ACTUAL" | tr 'A-F' 'a-f')" != "$(printf '%s' "$EXPECTED" | tr 'A-F' 'a-f')" ]; then
  fail "checksum mismatch for $ASSET (expected $EXPECTED, got $ACTUAL)"
fi
say "Verified SHA-256: $ACTUAL"

if [ "$DOWNLOAD_ONLY" -eq 1 ]; then
  KEEP="${WA_KEEP_ARCHIVE:-$INSTALL_DIR/$ASSET}"
  mkdir -p "$(dirname "$KEEP")"
  cp "$TMP_DIR/$ASSET" "$KEEP"
  say "Verified archive saved to $KEEP"
  exit 0
fi

tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR" || fail "could not extract $ASSET"
if [ ! -f "$TMP_DIR/wa" ] && [ -f "$TMP_DIR/wa-$VERSION-$TARGET/wa" ]; then
  mv "$TMP_DIR/wa-$VERSION-$TARGET/wa" "$TMP_DIR/wa"
fi
[ -f "$TMP_DIR/wa" ] || fail "archive $ASSET did not contain the wa binary"
chmod 0755 "$TMP_DIR/wa"
WA_AUTOSTART=0 "$TMP_DIR/wa" --help >/dev/null 2>&1 || fail "the downloaded wa binary could not run on this machine"

mkdir -p "$INSTALL_DIR" || fail "could not create $INSTALL_DIR"
if [ ! -w "$INSTALL_DIR" ]; then
  fail "$INSTALL_DIR is not writable; choose a user-writable --install-dir (no sudo is used)"
fi
rm -f "$INSTALL_DIR/wa.tmp.$$"
cp "$TMP_DIR/wa" "$INSTALL_DIR/wa.tmp.$$"
chmod 0755 "$INSTALL_DIR/wa.tmp.$$"
mv -f "$INSTALL_DIR/wa.tmp.$$" "$INSTALL_DIR/wa"

say ""
say "Installed wa $VERSION to $INSTALL_DIR/wa"
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ON_PATH=1 ;;
  *) ON_PATH=0 ;;
esac
if [ "$ON_PATH" -eq 0 ]; then
  say ""
  say "$INSTALL_DIR is not on your PATH. Add it with:"
  say "  export PATH=\"$INSTALL_DIR:\$PATH\""
  say "Add that line to your shell profile (~/.zshrc, ~/.bashrc, or ~/.profile), then restart your shell."
fi
say ""
say "Next steps:"
say "  wa pair --phone +15550000001   # link with an 8-character pair code (or: wa pair --qr)"
say "  wa tui                         # open the terminal interface"
