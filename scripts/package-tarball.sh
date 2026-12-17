#!/usr/bin/env bash
# Package one release binary into the archive shape the installers expect:
# a single `wa` at the root of the tarball, stored with mode 0755.
#
# The stored mode is part of the release contract. `install.sh` chmods the
# extracted file to 0755, but mise does not: it extracts the archive as it
# is stored, so a 0644 entry installs a binary the user cannot run.
#
# Usage: scripts/package-tarball.sh <binary> <tarball>
set -euo pipefail

src="${1:-}"
out="${2:-}"
if [ -z "$src" ] || [ -z "$out" ]; then
  echo "usage: scripts/package-tarball.sh <binary> <tarball>" >&2
  exit 2
fi
if [ ! -f "$src" ]; then
  echo "::error::no such binary: $src" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cp "$src" "$work/wa"
# The staged copy is what tar records, and a binary staged by
# download-artifact carries no executable bit. Set it before tarring.
chmod 0755 "$work/wa"
tar -czf "$out" -C "$work" wa
