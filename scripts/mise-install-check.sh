#!/usr/bin/env bash
# Prove the mise install path end to end against a served release fixture.
#
# mise downloads the release tarball and extracts it as it is stored: it does
# not add an executable bit. So the archive's stored mode decides whether
# `mise use -g github:espetro/wa@<version>` gives the user a binary they can
# run. This script serves the fixture, installs it with mise, and asserts the
# installed file is executable and runs.
#
# Usage: scripts/mise-install-check.sh <base-url> <version> <target>
#
#   base-url  URL the fixture release is served from, e.g. http://127.0.0.1:18766
#   version   release version without the leading "v"
#   target    release target, e.g. linux-x64-gnu
set -euo pipefail

base="${1:-}"
version="${2:-}"
target="${3:-}"
if [ -z "$base" ] || [ -z "$version" ] || [ -z "$target" ]; then
  echo "usage: scripts/mise-install-check.sh <base-url> <version> <target>" >&2
  exit 2
fi
base="${base%/}"

if ! command -v mise >/dev/null 2>&1; then
  echo "::error::mise is not on PATH; the mise install path cannot be checked" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/config" "$work/data" "$work/cache"
cat > "$work/config/config.toml" <<EOF
[tools."${base}/wa"]
version = "${version}"
url = "${base}/wa-{{ version }}-${target}.tar.gz"
EOF

export MISE_CONFIG_DIR="$work/config"
export MISE_DATA_DIR="$work/data"
export MISE_CACHE_DIR="$work/cache"
# the fixture config is written by this script, so it does not need to be
# trusted by hand and no prompt can block a CI run
export MISE_TRUSTED_CONFIG_PATHS="$work/config/config.toml"
export MISE_YES=1

spec="${base}/wa@${version}"
mise use -g "$spec"

install_dir="$(mise where "$spec" 2>/dev/null || true)"
if [ -z "$install_dir" ]; then
  echo "::error::mise did not report an install directory for $spec" >&2
  exit 1
fi
installed="$install_dir/wa"
if [ ! -f "$installed" ]; then
  echo "::error::mise installed no wa binary at $installed" >&2
  ls -l "$install_dir" >&2
  exit 1
fi
if [ ! -x "$installed" ]; then
  echo "::error::mise installed a non-executable wa ($installed). The tarball has to store wa with mode 0755." >&2
  ls -l "$installed" >&2
  exit 1
fi

export HOME="$work/home"
export XDG_STATE_HOME="$work/home/state"
export XDG_DATA_HOME="$work/home/data-home"
export XDG_CACHE_HOME="$work/home/cache-home"
export XDG_CONFIG_HOME="$work/home/config-home"
export XDG_RUNTIME_DIR="$work/run"
export WA_HUB_ADDR="$work/run/hub.addr"
export WA_SIDECAR_ADDR="$work/run/sidecar.addr"
export WA_SESSION_DB="$work/state/session.db"
export WA_AUTOSTART=0
mkdir -p "$HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR"

if ! "$installed" --help > "$work/help.txt" 2>&1; then
  echo "::error::the wa mise installed failed to run" >&2
  cat "$work/help.txt" >&2
  exit 1
fi

echo "ok: mise installed an executable wa from ${base}/wa-${version}-${target}.tar.gz"
