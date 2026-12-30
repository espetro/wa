#!/usr/bin/env bash
# Verb battery against a compiled `wa` binary. Every command runs against a
# fresh temporary HOME and XDG_STATE_HOME / XDG_RUNTIME_DIR / XDG_CONFIG_HOME /
# XDG_CACHE_HOME, plus
# unique endpoint paths, so it never touches a developer's live hub or WhatsApp
# session. On macOS the session database lives under the home directory, so the
# HOME has to be isolated too, not only the XDG directories.
set -euo pipefail

BIN="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
WORK="$(mktemp -d)"
mkdir -p "$WORK/home"
cleanup() {
  HOME="$WORK/home" \
    XDG_STATE_HOME="$WORK/state" XDG_RUNTIME_DIR="$WORK/run" XDG_CONFIG_HOME="$WORK/cfg" XDG_CACHE_HOME="$WORK/cache" \
    WA_HUB_ADDR="$WORK/run/hub.addr" WA_SIDECAR_ADDR="$WORK/run/sidecar.addr" \
    WA_SESSION_DB="$WORK/state/session.db" "$BIN" daemon stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

export HOME="$WORK/home"
export XDG_STATE_HOME="$WORK/state"
export XDG_RUNTIME_DIR="$WORK/run"
export XDG_CONFIG_HOME="$WORK/cfg"
export XDG_CACHE_HOME="$WORK/cache"
export WA_HUB_ADDR="$WORK/run/hub.addr"
export WA_SIDECAR_ADDR="$WORK/run/sidecar.addr"
export WA_SESSION_DB="$WORK/state/session.db"
export WA_AUTOSTART="0"

echo "==> help"
# The help is generated from the command table, so the assertion is on the
# description it carries, not on a hand-written header line.
"$BIN" --help | grep -q "WhatsApp hub client"

echo "==> sidecar stopped"
if "$BIN" sidecar status >/dev/null 2>&1; then
  echo "expected sidecar status to report stopped" >&2
  exit 1
fi

echo "==> daemon start"
"$BIN" daemon start
"$BIN" daemon status | grep -q "running"

echo "==> status (unpaired, read-only)"
"$BIN" status | grep -q '"connected":false'

echo "==> chats (empty)"
[ -z "$("$BIN" chats)" ]

echo "==> doctor"
"$BIN" doctor --json | grep -q '"hub_reachable":true'

echo "==> migrate (dry run)"
"$BIN" migrate --dry-run --json | grep -q '"dryRun":true'

echo "==> daemon stop"
"$BIN" daemon stop
if "$BIN" sidecar status >/dev/null 2>&1; then
  echo "expected daemon-spawned sidecar to stop with the daemon" >&2
  exit 1
fi

echo "native smoke passed"
