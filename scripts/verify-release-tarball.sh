#!/usr/bin/env bash
# Assert that a release tarball holds one executable `wa` at its root.
#
# The stored mode is what every consumer sees. `install.sh` chmods the
# extracted file, but mise extracts the archive as it is stored, so the
# stored mode has to be executable on its own. A 0644 entry is the defect
# that shipped in v0.1.0: `mise use -g github:espetro/wa@0.1.0` installed a
# file the user could not execute.
#
# Usage: scripts/verify-release-tarball.sh <tarball> [--run]
#
#   --run  extract the archive into an isolated HOME and execute the binary.
#          Only valid for an archive built for this host.
set -euo pipefail

tarball="${1:-}"
if [ -z "$tarball" ]; then
  echo "usage: scripts/verify-release-tarball.sh <tarball> [--run]" >&2
  exit 2
fi
shift

run=0
for arg in "$@"; do
  case "$arg" in
    --run) run=1 ;;
    *)
      echo "usage: scripts/verify-release-tarball.sh <tarball> [--run]" >&2
      exit 2
      ;;
  esac
done

if [ ! -f "$tarball" ]; then
  echo "::error::no such tarball: $tarball" >&2
  exit 1
fi

listing="$(tar -tvf "$tarball")"
entries="$(printf '%s\n' "$listing" | grep -c . || true)"
if [ "$entries" -ne 1 ]; then
  echo "::error::$tarball must hold exactly one entry (the wa binary), found $entries" >&2
  printf '%s\n' "$listing" >&2
  exit 1
fi

line="$(printf '%s\n' "$listing")"
mode="${line%% *}"
name="${line##* }"
if [ "$name" != "wa" ]; then
  echo "::error::$tarball must hold a binary named wa at its root, found '$name'" >&2
  exit 1
fi
if [ "${mode:0:1}" != "-" ]; then
  echo "::error::$tarball must hold a regular file, found mode '$mode'" >&2
  exit 1
fi
# owner execute is the bit that decides whether the user can run the file
if [ "${mode:3:1}" != "x" ]; then
  echo "::error::$tarball stores wa with mode '$mode'; mise extracts the stored mode, so it has to be executable (0755). Package it with scripts/package-tarball.sh." >&2
  exit 1
fi

echo "ok: $tarball stores wa with mode $mode"

if [ "$run" -eq 1 ]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  tar -xzf "$tarball" -C "$work"
  if [ ! -f "$work/wa" ]; then
    echo "::error::$tarball did not extract a wa binary" >&2
    exit 1
  fi
  if [ ! -x "$work/wa" ]; then
    echo "::error::the wa extracted from $tarball is not executable" >&2
    ls -l "$work/wa" >&2
    exit 1
  fi
  # Isolated environment: the run must not touch a live hub or a WhatsApp
  # session, and it must not write into the developer's real state paths.
  export HOME="$work/home"
  export XDG_STATE_HOME="$work/home/state"
  export XDG_DATA_HOME="$work/home/data"
  export XDG_CACHE_HOME="$work/home/cache"
  export XDG_CONFIG_HOME="$work/home/config"
  export XDG_RUNTIME_DIR="$work/run"
  export WA_SOCKET="$work/run/hub.sock"
  export WA_SIDECAR_SOCKET="$work/run/sidecar.sock"
  export WA_SESSION_DB="$work/state/session.db"
  export WA_AUTOSTART=0
  mkdir -p "$HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR"
  if ! (cd "$work" && ./wa --help > "$work/help.txt" 2>&1); then
    echo "::error::the wa extracted from $tarball failed to run" >&2
    cat "$work/help.txt" >&2
    exit 1
  fi
  echo "ok: the wa extracted from $tarball runs (WA_AUTOSTART=0 ./wa --help)"
fi
