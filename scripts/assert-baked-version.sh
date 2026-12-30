#!/usr/bin/env bash
# Assert that a wa binary reports the version it was baked with.
#
# `wa version` prints `wa <version>`. The version a binary carries is baked
# at build time: the Go sidecar through -ldflags, the hub through
# scriptc's --define. A binary that reports the wrong version tells the
# user they run something else than what they installed, so both the CI
# check and the release check compare the same string with the same
# script.
#
# The version comes from the VERSION file at the root of the repository
# (hub/vite.config.ts reads it), or from WA_VERSION when that is set, which
# is what the release does with the tag.
#
# Usage: scripts/assert-baked-version.sh <binary> <expected-version>
set -euo pipefail

binary="${1:-}"
expected="${2:-}"
if [ -z "$binary" ] || [ -z "$expected" ]; then
  echo "usage: scripts/assert-baked-version.sh <binary> <expected-version>" >&2
  exit 2
fi

if [ ! -f "$binary" ]; then
  echo "::error::no such binary: $binary" >&2
  exit 1
fi
if [ ! -x "$binary" ]; then
  echo "::error::$binary is not executable" >&2
  exit 1
fi

actual="$("$binary" version)"
if [ "$actual" != "wa $expected" ]; then
  echo "::error::wa version output '$actual' does not match expected 'wa $expected'" >&2
  exit 1
fi

echo "Baked version assertion passed: $actual"
