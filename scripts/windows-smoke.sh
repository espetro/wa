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
#   - the sidecar serves its own loopback endpoint and the hub reports the
#     sidecar's real state instead of a synthesized one
#   - `wa daemon stop` stops the daemon it started, over the transport
#   - `wa daemon stop` refuses a foreign pid and leaves that process alone
#
# What it does not prove, and says so out loud:
#   - the TUI has never run on a Windows console
#   - the pairing step needs a human on a Windows box
set -euo pipefail

BIN="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
WORK="$(mktemp -d)"

REAL_LOCALAPPDATA="${LOCALAPPDATA:-}"
REAL_APPDATA="${APPDATA:-}"
REAL_USERPROFILE="${USERPROFILE:-}"

STATE="$WORK/localappdata/wa"
HUB_LOG="$STATE/hub.log"
PID=""
FOREIGN_PID=""

# Run a command with a time limit.
#
# A command that never returns is a failure with a name, not a job that waits
# for the runner's timeout: the watchdog kills it and the smoke says which
# command hung.
run() {
  local limit="$1"
  shift
  "$@" &
  local pid=$!
  # The watchdog holds no pipe open: it must not keep the reader waiting.
  ( sleep "$limit"; kill -9 "$pid" 2>/dev/null || true ) >/dev/null 2>&1 &
  local watchdog=$!
  local code=0
  wait "$pid" || code=$?
  kill "$watchdog" 2>/dev/null || true
  if [ "$code" -eq 137 ]; then
    echo "timed out after ${limit}s: $*" >&2
    return 124
  fi
  return "$code"
}

cleanup() {
  if [ -n "$FOREIGN_PID" ]; then
    taskkill //PID "$FOREIGN_PID" //F >/dev/null 2>&1 || true
  fi
  if [ -n "$PID" ]; then
    taskkill //PID "$PID" //F >/dev/null 2>&1 || true
  fi
  if [ -f "$HUB_LOG" ]; then
    echo "==> the daemon's log"
    cat "$HUB_LOG" || true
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
run 30 "$BIN" --help | grep -q "wa — WhatsApp hub client"

echo "==> sidecar stopped"
if run 30 "$BIN" sidecar status >/dev/null 2>&1; then
  echo "expected sidecar status to report stopped" >&2
  exit 1
fi

echo "==> daemon start"
run 120 "$BIN" daemon start
PID="$(cat "$STATE/hub.pid")"
run 30 "$BIN" daemon status | grep -q "running"

echo "==> the hub published its endpoint"
ADDR_FILE="$STATE/hub.addr"
[ -f "$ADDR_FILE" ] || { echo "expected $ADDR_FILE to exist" >&2; exit 1; }
grep -q "^port=" "$ADDR_FILE" || { echo "expected a port in the address file" >&2; exit 1; }
grep -q "^token=" "$ADDR_FILE" || { echo "expected a token in the address file" >&2; exit 1; }
sed 's/^token=.*/token=<redacted>/' "$ADDR_FILE"

echo "==> the sidecar published its endpoint"
SIDECAR_ADDR_FILE="$STATE/sidecar.addr"
[ -f "$SIDECAR_ADDR_FILE" ] || { echo "expected $SIDECAR_ADDR_FILE to exist" >&2; exit 1; }
grep -q "^port=" "$SIDECAR_ADDR_FILE" || { echo "expected a port in the sidecar address file" >&2; exit 1; }
grep -q "^token=" "$SIDECAR_ADDR_FILE" || { echo "expected a token in the sidecar address file" >&2; exit 1; }
sed 's/^token=.*/token=<redacted>/' "$SIDECAR_ADDR_FILE"

echo "==> the sidecar answers on its loopback endpoint"
run 60 "$BIN" sidecar status --text | tee "$WORK/sidecar.txt"
grep -q "endpoint:.*live" "$WORK/sidecar.txt" || {
  echo "expected the sidecar to be reachable over its published endpoint" >&2
  exit 1
}

echo "==> the client reaches the hub over the published endpoint"
run 60 "$BIN" status --json | tee "$WORK/status.json"
grep -q '"connected":false' "$WORK/status.json" || {
  echo "expected the hub to report connected:false (the device is not paired)" >&2
  exit 1
}

echo "==> doctor sees the hub and the sidecar"
run 60 "$BIN" doctor --json | tee "$WORK/doctor.json"
grep -q '"hub_reachable":true' "$WORK/doctor.json"
# The sidecar is reachable but may be "warn" if no device is paired (that's fine:
# the sidecar is healthy, just not linked to a phone). Accept pass or warn.
grep -q '"name":"sidecar","status":"\(pass\|warn\)"' "$WORK/doctor.json" || {
  echo "expected the doctor to find the sidecar reachable (pass or warn)" >&2
  grep -o '"name":"sidecar"[^}]*}' "$WORK/doctor.json" >&2 || true
  exit 1
}
if grep -q "ENOTSUP" "$WORK/doctor.json"; then
  echo "expected no ENOTSUP: the sidecar speaks TCP on Windows" >&2
  exit 1
fi

echo "==> wa daemon stop stops the daemon it started"
run 120 "$BIN" daemon stop | tee "$WORK/stop.txt"
grep -q "hub stopped" "$WORK/stop.txt" || {
  echo "expected wa daemon stop to report the daemon as stopped" >&2
  exit 1
}
sleep 1
if tasklist //FI "PID eq $PID" //NH 2>/dev/null | grep -qi "wa.exe"; then
  echo "expected the daemon (pid $PID) to be gone" >&2
  exit 1
fi
PID=""

echo "==> a foreign pid is refused and left running"
# A process that is not this wa daemon. The pid file is what wa reads, so
# the foreign pid is put there.
FOREIGN_PID="$(powershell.exe -NoProfile -NonInteractive -Command \
  "Start-Process -FilePath 'ping.exe' -ArgumentList '-t','127.0.0.1' -PassThru | Select-Object -ExpandProperty Id" \
  | tr -d '\r\n ')"
if [ -z "$FOREIGN_PID" ]; then
  echo "expected a foreign pid to start" >&2
  exit 1
fi
echo "$FOREIGN_PID" > "$STATE/hub.pid"
STOP_OUT="$(run 120 "$BIN" daemon stop 2>&1 || true)"
echo "$STOP_OUT"
grep -q "refusing to stop" <<<"$STOP_OUT" || {
  echo "expected wa daemon stop to refuse a foreign pid" >&2
  exit 1
}
grep -qi "ping.exe" <<<"$STOP_OUT" || {
  echo "expected the refusal to name the foreign process" >&2
  exit 1
}
if ! tasklist //FI "PID eq $FOREIGN_PID" //NH 2>/dev/null | grep -qi "ping.exe"; then
  echo "expected the foreign process (pid $FOREIGN_PID) to be left running" >&2
  exit 1
fi
taskkill //PID "$FOREIGN_PID" //F >/dev/null 2>&1 || true
FOREIGN_PID=""

echo "==> known boundary: the TUI has never run on a Windows console"
echo "    the CLI, the daemon and the sidecar are proven here; the terminal"
echo "    interface and the pairing step still need a human on a Windows box."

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
