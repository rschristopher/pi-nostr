#!/usr/bin/env bash
# nostr-path-doctor.sh — check the whole phone-to-Pi delivery path and report
# where it is broken. Required checks fail the script: config, relay service,
# listening port, installed skill and extension files, topic keys. Best-effort
# checks only warn: the live relay probe (needs node and the installed
# extension), undelivered DM wraps, and debug-log freshness. Run after any
# rebuild or whenever the phone path feels stuck.
set -u

CONFIG_DIR="${PI_NOSTR_HOME:-$HOME/.config/pi-nostr}"
CONFIG="$CONFIG_DIR/config.json"
SKILL_DIR="$HOME/.pi/agent/skills/share-nostr"
EXT_DIR="$HOME/.pi/agent/extensions"
UNIT_NAME="agent-to-nostr-relay.service"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

fails=0
warns=0
pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; fails=$((fails + 1)); }
warn() { printf 'WARN  %s\n' "$1"; warns=$((warns + 1)); }

# 1. Config file.
if [ -f "$CONFIG" ] && python3 -c "
import json, sys
c = json.load(open(sys.argv[1]))
assert c.get('relay') and c.get('userPubkey') and c.get('publicUrl')
" "$CONFIG" 2>/dev/null; then
  pass "config.json has relay, userPubkey, publicUrl"
else
  fail "config.json missing or incomplete at $CONFIG"
fi

# 2. Relay service or process.
if systemctl --user is-active --quiet "$UNIT_NAME" 2>/dev/null; then
  pass "relay service $UNIT_NAME is active"
elif pgrep -x agent-to-nostr-relay >/dev/null 2>&1; then
  pass "relay process is running (not via systemd)"
else
  fail "relay is not running"
fi

# 3. Listening port, taken from the config relay URL.
RELAY_URL=$(python3 -c "import json; print(json.load(open('$CONFIG')).get('relay', ''))" 2>/dev/null)
PORT=$(printf '%s' "$RELAY_URL" | sed -n 's/.*:\([0-9]*\)$/\1/p')
if [ -n "$PORT" ]; then
  if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
    exec 3>&- 3<&-
    pass "relay is listening on 127.0.0.1:$PORT"
  else
    fail "nothing listening on 127.0.0.1:$PORT"
  fi
else
  fail "could not read a port from the config relay URL"
fi

# 4. Installed skill and extension files.
missing=0
for f in \
  "$SKILL_DIR/SKILL.md" \
  "$SKILL_DIR/scripts/get-topic.sh" \
  "$SKILL_DIR/bin/publish-nostr-topic" \
  "$EXT_DIR/set-session-name.ts" \
  "$EXT_DIR/nostr-dm-topic-sync/index.ts"; do
  if [ ! -f "$f" ]; then
    fail "missing installed file: $f"
    missing=1
  fi
done
[ "$missing" -eq 0 ] && pass "skill and extension files are installed"

# 5. Topic directories each hold a key.
topic_count=0
keyless=0
if [ -d "$CONFIG_DIR/topics" ]; then
  for dir in "$CONFIG_DIR"/topics/*/; do
    [ -d "$dir" ] || continue
    topic_count=$((topic_count + 1))
    if [ ! -f "$dir/key" ]; then
      fail "topic directory without a key: $dir"
      keyless=1
    fi
  done
fi
if [ "$topic_count" -gt 0 ] && [ "$keyless" -eq 0 ]; then
  pass "$topic_count topic director(y/ies), each with a key"
elif [ "$topic_count" -eq 0 ]; then
  warn "no topics yet; nothing shared with Damus"
fi

# 6. Live relay probe and undelivered wraps (best effort).
if command -v node >/dev/null 2>&1 && [ -d "$EXT_DIR/nostr-dm-topic-sync/node_modules" ]; then
  probe=$(node "$SCRIPT_DIR/relay-delivery-check.cjs" 2>&1)
  probe_status=$?
  while IFS= read -r line; do
    case "$line" in
      "relay reachable: yes"*) pass "$line" ;;
      "relay reachable: no"*)  fail "$line" ;;
      *"undelivered wrap(s)"*)
        case "$line" in
          *" 0 undelivered"*) pass "$line" ;;
          *) warn "$line — the extension may not be attached to a live session" ;;
        esac ;;
      *) printf '%s\n' "$line" ;;
    esac
  done <<< "$probe"
  [ "$probe_status" -ne 0 ] && true
else
  warn "node or the extension node_modules missing; skipped the live relay probe"
fi

# 7. Debug-log freshness. The extension only writes while attached to a live
# session, so a quiet log is a warning, never a failure.
DEBUG_LOG="$CONFIG_DIR/debug.log"
if [ -f "$DEBUG_LOG" ]; then
  age=$(( $(date +%s) - $(stat -c %Y "$DEBUG_LOG") ))
  if [ "$age" -lt 900 ]; then
    pass "debug.log active (${age}s ago)"
  else
    warn "debug.log quiet for ${age}s — the extension may not be attached to a live session"
  fi
else
  warn "no debug.log yet; the extension has never run"
fi

echo ""
if [ "$fails" -gt 0 ]; then
  echo "doctor: $fails failure(s), $warns warning(s)"
  exit 1
fi
echo "doctor: all required checks passed, $warns warning(s)"
exit 0