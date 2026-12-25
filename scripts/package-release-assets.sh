#!/usr/bin/env bash
# Package the release binaries into the assets the GitHub Release publishes.
#
# A release ships one tarball per Linux and macOS target, one zip for
# Windows, and a SHA256SUMS manifest that covers exactly those archives. The
# raw binaries stay internal: the archive holds the same bytes, and every
# installer downloads the archive. The installers live in the repo and are
# linked from the README; they are not published as release assets.
#
# The published set is four tarballs (linux-x64-gnu, linux-x64-musl,
# linux-arm64-gnu, darwin-arm64), the Windows zip and the manifest. macOS is
# arm64 only: an Intel Mac runs the arm64 binary under Rosetta 2.
#
# The Windows archive is optional. The Windows build job is best-effort: it
# does not gate the release, so a release can be cut without it. When the
# archive is absent the published set is the four tarballs and the manifest,
# and the installers that want the Windows archive report that it is missing.
#
# Every tarball holds a single `wa` at its root with mode 0755. The mode
# matters: `mise` extracts the archive without adding the executable bit, so
# a 0644 entry installs a binary the user cannot run. `install.sh` masks the
# mode with `chmod 0755` after extraction, but mise does not.
#
# The Windows zip holds exactly one file: `wa.exe`. A zip with anything else
# in it is not the archive this release ships, so it is refused here rather
# than published.
#
# Usage: scripts/package-release-assets.sh <bin-dir> <out-dir> <version>
#
#   bin-dir  directory holding the raw wa-<version>-<target> binaries and the
#            wa-<version>-windows-x64.zip archive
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
windows_zip="wa-${version}-windows-x64.zip"
# The Windows archive is not a raw binary: it is shipped as it is, and it
# must not be tarred again.
assets=()
for f in "wa-${version}-"*; do
  [ "$f" = "$windows_zip" ] && continue
  assets+=("$f")
done
if [ "${#assets[@]}" -ne 4 ]; then
  echo "::error::expected 4 release binaries, found ${#assets[@]}" >&2
  printf '%s\n' "${assets[@]}" >&2
  exit 1
fi

for f in "${assets[@]}"; do
  "$root/scripts/package-tarball.sh" "$f" "$out_dir/${f}.tar.gz"
done

# The Windows archive is built by the Windows job and shipped as it is: the
# zip holds the binary the Windows smoke test ran. The job is best-effort, so
# the archive may be absent and the release goes out without it.
have_windows=0
if [ -f "$windows_zip" ]; then
  have_windows=1
  cp "$windows_zip" "$out_dir/$windows_zip"

  # The archive has to hold exactly wa.exe and nothing else.
  if ! command -v python3 >/dev/null 2>&1; then
    echo "::error::python3 is required to check the Windows archive" >&2
    exit 1
  fi
  if ! python3 - "$out_dir/$windows_zip" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    names = z.namelist()
if names != ["wa.exe"]:
    print(f"::error::the Windows archive holds {names}, expected exactly wa.exe")
    sys.exit(1)
PY
  then
    exit 1
  fi
else
  echo "::notice::the Windows archive is missing; the release ships without it"
fi

cd "$out_dir"
# The manifest covers exactly the archives, and nothing else: the installers
# look the asset they downloaded up in it.
if [ "$have_windows" -eq 1 ]; then
  sha256sum -- wa-*.tar.gz "$windows_zip" > SHA256SUMS
else
  sha256sum -- wa-*.tar.gz > SHA256SUMS
fi

tarballs=(wa-*.tar.gz)
if [ "${#tarballs[@]}" -ne 4 ]; then
  echo "::error::expected 4 release tarballs, found ${#tarballs[@]}" >&2
  printf '%s\n' "${tarballs[@]}" >&2
  exit 1
fi
manifest_lines="$(wc -l < SHA256SUMS | tr -d ' ')"
expected_lines=4
[ "$have_windows" -eq 1 ] && expected_lines=5
if [ "$manifest_lines" -ne "$expected_lines" ]; then
  echo "::error::expected SHA256SUMS to list $expected_lines archives, found $manifest_lines" >&2
  exit 1
fi
for f in "${tarballs[@]}"; do
  grep -q "  $f\$" SHA256SUMS || {
    echo "::error::SHA256SUMS does not list $f" >&2
    cat SHA256SUMS >&2
    exit 1
  }
done
if [ "$have_windows" -eq 1 ]; then
  grep -q "  $windows_zip\$" SHA256SUMS || {
    echo "::error::SHA256SUMS does not list $windows_zip" >&2
    cat SHA256SUMS >&2
    exit 1
  }
fi
# The published set is the four tarballs, the Windows zip when there is one,
# and the manifest. The attach step uploads this directory, so a leftover file
# here would ship an extra asset.
all=(*)
expected_assets=5
[ "$have_windows" -eq 1 ] && expected_assets=6
if [ "${#all[@]}" -ne "$expected_assets" ]; then
  echo "::error::expected $expected_assets release assets (4 tarballs, the windows zip, SHA256SUMS), found ${#all[@]}" >&2
  printf '%s\n' "${all[@]}" >&2
  exit 1
fi
wa_files=(wa-*)
expected_wa=4
[ "$have_windows" -eq 1 ] && expected_wa=5
if [ "${#wa_files[@]}" -ne "$expected_wa" ]; then
  echo "::error::expected $expected_wa wa-* assets, found ${#wa_files[@]}" >&2
  printf '%s\n' "${wa_files[@]}" >&2
  exit 1
fi

ls -1 "$out_dir"
