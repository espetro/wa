#!/usr/bin/env bash
# Package the release binaries into the assets the GitHub Release publishes.
#
# A release ships eight files: one tarball per target, a SHA256SUMS manifest
# that covers exactly those tarballs, and the two installers. The raw
# binaries stay internal: the tarball holds the same bytes, and every
# installer downloads the tarball.
#
# Every tarball holds a single `wa` at its root with mode 0755. The mode
# matters: `mise` extracts the archive without adding the executable bit, so
# a 0644 entry installs a binary the user cannot run. `install.sh` masks the
# mode with `chmod 0755` after extraction, but mise does not.
#
# Usage: scripts/package-release-assets.sh <bin-dir> <out-dir> <version>
#
#   bin-dir  directory holding the raw wa-<version>-<target> binaries
#   out-dir  directory the published assets are staged in (must be empty)
#   version  release version without the leading "v"
set -euo pipefail

bin_dir="${1:-}"
out_dir="${2:-}"
version="${3:-}"
if [ -z "$bin_dir" ] || [ -z "$out_dir" ] || [ -z "$version" ]; then
  echo "usage: scripts/package-release-assets.sh <bin-dir> <out-dir> <version>" >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
shopt -s nullglob

[ -d "$bin_dir" ] || { echo "::error::no such directory: $bin_dir" >&2; exit 1; }

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"
if [ -n "$(ls -A "$out_dir")" ]; then
  echo "::error::$out_dir is not empty; the published set has to be staged from scratch" >&2
  ls -1 "$out_dir" >&2
  exit 1
fi

cd "$bin_dir"
assets=("wa-${version}-"*)
if [ "${#assets[@]}" -ne 5 ]; then
  echo "::error::expected 5 release binaries, found ${#assets[@]}" >&2
  printf '%s\n' "${assets[@]}" >&2
  exit 1
fi

for f in "${assets[@]}"; do
  "$root/scripts/package-tarball.sh" "$f" "$out_dir/${f}.tar.gz"
done

cd "$out_dir"
# The manifest covers exactly the tarballs, and nothing else: the installers
# look the asset they downloaded up in it.
sha256sum -- wa-*.tar.gz > SHA256SUMS
cp "$root/install.sh" "$root/install.ps1" .

tarballs=(wa-*.tar.gz)
if [ "${#tarballs[@]}" -ne 5 ]; then
  echo "::error::expected 5 release tarballs, found ${#tarballs[@]}" >&2
  printf '%s\n' "${tarballs[@]}" >&2
  exit 1
fi
manifest_lines="$(wc -l < SHA256SUMS | tr -d ' ')"
if [ "$manifest_lines" -ne 5 ]; then
  echo "::error::expected SHA256SUMS to list 5 tarballs, found $manifest_lines" >&2
  exit 1
fi
for f in "${tarballs[@]}"; do
  grep -q "  $f\$" SHA256SUMS || {
    echo "::error::SHA256SUMS does not list $f" >&2
    cat SHA256SUMS >&2
    exit 1
  }
done
# The published set is exactly eight files. The attach step uploads this
# directory, so a leftover file here would ship a ninth asset.
all=(*)
if [ "${#all[@]}" -ne 8 ]; then
  echo "::error::expected 8 release assets (5 tarballs, SHA256SUMS, install.sh, install.ps1), found ${#all[@]}" >&2
  printf '%s\n' "${all[@]}" >&2
  exit 1
fi
wa_files=(wa-*)
if [ "${#wa_files[@]}" -ne 5 ]; then
  echo "::error::expected 5 wa-* assets, found ${#wa_files[@]}" >&2
  printf '%s\n' "${wa_files[@]}" >&2
  exit 1
fi

ls -1 "$out_dir"
