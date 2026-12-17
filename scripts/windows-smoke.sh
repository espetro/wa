#!/usr/bin/env bash
# Smoke test for the compiled Windows binary.
#
# It runs the real wa.exe against an isolated profile: HOME, USERPROFILE,
# LOCALAPPDATA, APPDATA and TEMP point into a temporary directory, so the
# smoke never touches the developer's or the runner's own wa state.
#
# What it proves:
#   - the Windows binary starts and answers on its published loopback endpoint
#   - the endpoint is published in the address file, with a port and a token
#   - the client reaches the hub over TCP and the doctor sees it
#
# What it does not prove, and says so out loud:
#   - the sidecar does not speak TCP yet, so the hub reports connected:false
#   - `wa daemon stop` cannot verify the daemon's process identity on Windows
#     yet, so the daemon is stopped by hand with taskkill
set -euo pipefail

BIN="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
WORK="$(mktemp -d)"

REAL_LOCALAPPDATA="${LOCALAPPDATA:-}"
REAL_APPDATA="${APPDATA:-}"
REAL_USERPROFILE="${USERPROFILE:-}"

PID=""
cleanup() {
  if [ -n "$PID" ]; then
    taskkill //PID "$PID" //F >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/home" "$WORK/localappdata" "$WORK/appdata" "$WORK/tmp"

export HOME="$WORK/home"
export USERPROFILE="$WORK/home"
export LOCALAPPDATA="$(cygpath -w "$WORK/localappdata")"
export APPDATA="$(cygpath -w "$WORK/appdata")"
export TEMP="$(cygpath -w "$WORK/tmp")"
export TMP="$TEMP"
export WA_AUTOSTART="0"

echo "==> the binary is a Windows executable"
head -c 2 "$BIN" | grep -q "MZ" || { echo "expected a PE executable" >&2; exit 1; }

echo "==> help"
"$BIN" --help | grep -q "wa — WhatsApp hub client"

echo "==> sidecar stopped"
if "$BIN" sidecar status >/dev/null 2>&1; then
  echo "expected sidecar status to report stopped" >&2
  exit 1
fi

echo "==> daemon start"
"$BIN" daemon start
"$BIN" daemon status | grep -q "running"

echo "==> the hub published its endpoint"
ADDR_FILE="$WORK/localappdata/wa/hub.addr"
[ -f "$ADDR_FILE" ] || { echo "expected $ADDR_FILE to exist" >&2; exit 1; }
grep -q "^port=" "$ADDR_FILE" || { echo "expected a port in the address file" >&2; exit 1; }
grep -q "^token=" "$ADDR_FILE" || { echo "expected a token in the address file" >&2; exit 1; }
sed 's/^token=.*/token=<redacted>/' "$ADDR_FILE"

echo "==> the client reaches the hub over the published endpoint"
"$BIN" status --json | grep -q '"connected":false'
"$BIN" status --json

echo "==> doctor sees the hub"
"$BIN" doctor --json | grep -q '"hub_reachable":true'

echo "==> known boundary: the sidecar has no Windows transport yet"
echo "    the hub is reachable, but it has no sidecar to talk WhatsApp through,"
echo "    so it reports connected:false and the doctor reports the sidecar as"
echo "    unreachable. That is the state of the port, not a passing check."
"$BIN" doctor --json | grep -E '"(hub|sidecar)"' || true

echo "==> known boundary: wa daemon stop cannot verify the process identity"
PID="$(cat "$WORK/localappdata/wa/hub.pid")"
if "$BIN" daemon stop; then
  echo "expected wa daemon stop to refuse on Windows" >&2
  exit 1
fi
taskkill //PID "$PID" //F
PID=""
sleep 1
STATUS="$("$BIN" daemon status || true)"
echo "$STATUS"
grep -q "stopped" <<<"$STATUS"

echo "==> the default state paths stayed untouched"
if [ -n "$REAL_LOCALAPPDATA" ] && [ -d "$REAL_LOCALAPPDATA/wa" ]; then
  echo "expected no $REAL_LOCALAPPDATA/wa" >&2
  exit 1
fi
if [ -n "$REAL_APPDATA" ] && [ -d "$REAL_APPDATA/wa" ]; then
  echo "expected no $REAL_APPDATA/wa" >&2
  exit 1
fi
if [ -n "$REAL_USERPROFILE" ] && [ -d "$REAL_USERPROFILE/.local/state/wa" ]; then
  echo "expected no $REAL_USERPROFILE/.local/state/wa" >&2
  exit 1
fi

echo "windows smoke passed"
