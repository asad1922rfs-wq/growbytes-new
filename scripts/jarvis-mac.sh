#!/usr/bin/env bash
# JARVIS on your Mac: log in, and JARVIS opens in its own Chrome window, already listening for "Hey Jarvis".
#
#   scripts/jarvis-mac.sh open [URL]        open JARVIS now
#   scripts/jarvis-mac.sh install [URL]     open JARVIS every time you log in
#   scripts/jarvis-mac.sh uninstall         stop opening it at login (and stop the local server)
#   scripts/jarvis-mac.sh status
#
# URL defaults to the local server, http://localhost:3000/admin/jarvis/?autostart=1.
# Once the site is deployed, pass the live address instead, for example
#   scripts/jarvis-mac.sh install https://www.growbytes.co/admin/jarvis/?autostart=1
#
# With a localhost URL, "install" also runs the site's production server at login
# (npm run start), building it first if needed. Keep this project in a permanent folder:
# the login items point at it.
#
# JARVIS gets its own Chrome profile, so its microphone permission and sign-in stay
# separate from your everyday browsing. The first time, allow the microphone and sign in.
set -euo pipefail

ACTION="${1:-open}"
URL="${2:-${JARVIS_URL:-http://localhost:3000/admin/jarvis/?autostart=1}}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
APP_LABEL="co.growbytes.jarvis"
SERVER_LABEL="co.growbytes.jarvis-server"
PROFILE="$HOME/Library/Application Support/Growbytes JARVIS"
LOGS="$HOME/Library/Logs/Growbytes JARVIS"
CHROME="/Applications/Google Chrome.app"

is_local() { [[ "$URL" == http://localhost* || "$URL" == http://127.0.0.1* ]]; }

node_bin() {
  # Node from PATH, or the copy in ~/.local/node used during setup.
  if command -v node >/dev/null 2>&1; then dirname "$(command -v node)"; return; fi
  if [[ -x "$HOME/.local/node/bin/node" ]]; then echo "$HOME/.local/node/bin"; return; fi
  echo "Node.js not found. Install it from nodejs.org first." >&2
  exit 1
}

wait_for_server() {
  is_local || return 0
  local base="${URL%%/admin*}"
  for _ in $(seq 1 90); do
    curl -fs -o /dev/null "$base/" && return 0
    sleep 1
  done
  echo "The server at $base did not answer within 90 seconds." >&2
}

open_jarvis() {
  [[ -d "$CHROME" ]] || { echo "Google Chrome is required for voice. Install it first." >&2; exit 1; }
  wait_for_server
  mkdir -p "$PROFILE"
  # A separate profile makes Chrome start a fresh instance, so these flags apply:
  # --app gives a window with no tabs or address bar; the autoplay flag lets JARVIS
  # speak without a click first.
  open -na "$CHROME" --args \
    --user-data-dir="$PROFILE" \
    --app="$URL" \
    --autoplay-policy=no-user-gesture-required \
    --window-size=1600,1000 \
    --no-first-run --no-default-browser-check
}

write_plist() { # label, program arguments (one per line), keepalive
  local label="$1" args="$2" keep="$3" file="$AGENTS/$1.plist"
  mkdir -p "$AGENTS" "$LOGS"
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "  <key>Label</key><string>$label</string>"
    echo '  <key>ProgramArguments</key><array>'
    while IFS= read -r a; do
      [[ -n "$a" ]] || continue
      a="${a//&/&amp;}"; a="${a//</&lt;}"; a="${a//>/&gt;}"
      printf '    <string>%s</string>\n' "$a"
    done <<<"$args"
    echo '  </array>'
    echo "  <key>WorkingDirectory</key><string>$ROOT</string>"
    echo '  <key>EnvironmentVariables</key><dict>'
    echo "    <key>PATH</key><string>$(node_bin):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>"
    echo '  </dict>'
    echo '  <key>RunAtLoad</key><true/>'
    [[ "$keep" == yes ]] && echo '  <key>KeepAlive</key><true/>'
    echo "  <key>StandardOutPath</key><string>$LOGS/$label.log</string>"
    echo "  <key>StandardErrorPath</key><string>$LOGS/$label.log</string>"
    echo '</dict></plist>'
  } >"$file"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$file"
}

case "$ACTION" in
  open)
    open_jarvis
    ;;
  install)
    if is_local; then
      export PATH="$(node_bin):$PATH"
      if [[ ! -f "$ROOT/.next/BUILD_ID" ]]; then
        echo "Building the site once (this takes a minute)…"
        (cd "$ROOT" && npm run build)
      fi
      write_plist "$SERVER_LABEL" "$(node_bin)/npm
run
start" yes
      echo "Local server will run at login: $SERVER_LABEL"
    fi
    write_plist "$APP_LABEL" "/bin/bash
$ROOT/scripts/jarvis-mac.sh
open
$URL" no
    echo "JARVIS will open at login: $URL"
    echo "Logs: $LOGS"
    ;;
  uninstall)
    for label in "$APP_LABEL" "$SERVER_LABEL"; do
      launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
      rm -f "$AGENTS/$label.plist"
    done
    echo "JARVIS will no longer open at login."
    ;;
  status)
    for label in "$APP_LABEL" "$SERVER_LABEL"; do
      if [[ -f "$AGENTS/$label.plist" ]]; then echo "$label: installed"; else echo "$label: not installed"; fi
    done
    ;;
  *)
    sed -n '2,20p' "$0"
    exit 1
    ;;
esac
