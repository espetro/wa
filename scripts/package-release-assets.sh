#!/usr/bin/env bash
# Package the release binaries into the artifacts the GitHub Release publishes.
#
# Every tarball holds a single `wa` at its root with mode 0755. The mode
# matters: `mise` extracts the archive without adding the executable bit, so
# a 0644 entry installs a binary the user cannot run. `install.sh` masks the
# mode with `chmod 0755` after extraction, but mise does not.
#
# Usage: scripts/package-release-assets.sh <dist-dir> <version>
#
#   dist-dir  directory holding the raw wa-<version>-<target> binaries
#   version   release version without the leading "v"
set -euo pipefail

dist="${1:-}"
version="${2:-}"
if [ -z "$dist" ] || [ -z "$version" ]; then
  echo "usage: scripts/package-release-assets.sh <dist-dir> <version>" >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
shopt -s nullglob

cd "$dist"
assets=("wa-${version}-"*)
if [ "${#assets[@]}" -ne 5 ]; then
  echo "::error::expected 5 release binaries, found ${#assets[@]}" >&2
  printf '%s\n' "${assets[@]}" >&2
  exit 1
fi

for f in "${assets[@]}"; do
  "$root/scripts/package-tarball.sh" "$f" "${f}.tar.gz"
done

packages=("wa-${version}-"*)
sha256sum -- "${packages[@]}" > SHA256SUMS
# per-asset .sha256 files so an installer can verify one download
for f in "${packages[@]}"; do
  sha256sum "$f" > "$f.sha256"
done
cp "$root/install.sh" "$root/install.ps1" .

# The attach step uploads dist/wa-*, so the set of files behind that glob has
# to be exactly what we ship: 5 binaries, 5 tarballs and a .sha256 next to
# each of those 10 files. Anything else in dist/ is a leftover that the glob
# would pick up.
shipped=("wa-${version}-"*)
if [ "${#shipped[@]}" -ne 20 ]; then
  echo "::error::expected 20 release assets (5 binaries, 5 tarballs, 10 checksums), found ${#shipped[@]}" >&2
  printf '%s\n' "${shipped[@]}" >&2
  exit 1
fi
all=(*)
if [ "${#all[@]}" -ne 23 ]; then
  echo "::error::expected 23 files in dist (20 assets, SHA256SUMS, install.sh, install.ps1), found ${#all[@]}" >&2
  printf '%s\n' "${all[@]}" >&2
  exit 1
fi

cat SHA256SUMS
