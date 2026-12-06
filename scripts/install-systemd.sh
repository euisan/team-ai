#!/usr/bin/env bash
# Install (or remove) a systemd user service that runs the relay in the
# foreground.
#
#   teamai server   -> the unit's ExecStart
#
# `teamai start` is not used here: it opens the dashboard and returns, so a
# unit pointed at it would look stopped the moment the screen closed. The
# server keeps running on its own under systemd's supervision instead.
set -euo pipefail

UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$UNIT_DIR/teamai.service"
ACTION=install
DRY_RUN=false

usage() {
  cat <<'USAGE'
Usage: install-systemd.sh [--uninstall] [--dry-run]

  (default)     write ~/.config/systemd/user/teamai.service and enable it
  --uninstall   disable the unit, then remove the unit file
  --dry-run     print what would change, write nothing
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) ACTION=uninstall ;;
    --dry-run)   DRY_RUN=true ;;
    -h|--help)   usage; exit 0 ;;
    *)           echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

run() { if [ "$DRY_RUN" = true ]; then printf '   would run: %s\n' "$*"; else "$@"; fi; }

if [ "$ACTION" = uninstall ]; then
  if [ -f "$UNIT" ]; then
    run systemctl --user disable --now teamai 2>/dev/null || true
    run rm -f "$UNIT"
    run systemctl --user daemon-reload
    echo "Removed $UNIT"
  else
    echo "No unit at $UNIT"
  fi
  exit 0
fi

# Resolve both paths at install time: a user unit inherits no shell PATH, and
# an absolute ExecStart is what keeps it working after the shell is gone.
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { echo "node not found on PATH" >&2; exit 1; }

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="$REPO_ROOT/dist/src/cli.js"
if [ ! -f "$CLI" ]; then
  # A linked install keeps its build under the link target instead of this
  # checkout; follow it rather than pointing at a file that is not there.
  LINKED="$(command -v teamai || true)"
  [ -n "$LINKED" ] || { echo "neither $CLI nor a teamai on PATH; run npm run build first" >&2; exit 1; }
  CLI="$(readlink -f "$LINKED")"
fi
[ -f "$CLI" ] || { echo "not a file: $CLI" >&2; exit 1; }

# PATH carries what the relay spawns: node, the warm-up's `codex`/`agy`, and
# the other agents' usage probes. Without it a service started at login finds
# only what the system manager itself has.
unit() {
  cat <<UNIT
[Unit]
Description=TeamAI relay (Claude Code and Codex CLI account pool)

[Service]
Type=simple
WorkingDirectory=%h
ExecStart=$NODE_BIN $CLI server
Environment=HOME=$HOME
Environment=PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=1
TimeoutStopSec=20

[Install]
WantedBy=default.target
UNIT
}

if [ "$DRY_RUN" = true ]; then
  echo "--- would write $UNIT ---"
  unit
  echo "--- then ---"
  echo "   systemctl --user daemon-reload"
  echo "   systemctl --user enable --now teamai"
  exit 0
fi

mkdir -p "$UNIT_DIR"
unit > "$UNIT"
systemctl --user daemon-reload
systemctl --user enable teamai
echo "Installed $UNIT"
echo
echo "Start it now, and stop the relay you started by hand first if one is running:"
echo "  teamai stop && systemctl --user start teamai"
echo
echo "Check it with: systemctl --user status teamai && teamai status"
