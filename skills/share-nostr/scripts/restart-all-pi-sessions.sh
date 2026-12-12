#!/bin/sh
# Restart every Pi session. This is the nuclear option.
#
# It kills EVERY pi process on the machine, waits until every one of them is
# actually dead, and only then runs the tmux restore so each topic comes back
# with `pi --continue --name TOPIC`. Window 0 is never touched.
#
# The guarantee this script exists to provide: when it is done killing, no pi
# process is left alive. It does not kill "the pi in each topic window" and
# hope; it kills all pi, verifies the count reached zero, and refuses to
# restore until it did.
#
# It is meant to be run detached, from outside any Pi session: a "restart all"
# command that arrives over the phone kills the session it arrived in, so the
# kill-and-restore must not live inside a Pi process. Run it with setsid/nohup
# (or from a plain shell) and it survives the death of every Pi session.
set -eu

config_dir="${PI_NOSTR_HOME:-$HOME/.config/pi-nostr}"
topics_dir="$config_dir/topics"
restore_script="$(dirname "$0")/restore-pi-nostr-tmux.sh"

# The name of the process to kill. Matched exactly against the process name.
PI_PROC="pi"

# pi_pids prints the pid of every running pi process, or nothing.
pi_pids() {
  pgrep -x "$PI_PROC" 2>/dev/null || true
}

if [ -z "${TMUX:-}" ]; then
  echo "This script must be run inside tmux."
  exit 1
fi

# --- Kill every pi process -------------------------------------------------
# First pass: ask politely with SIGTERM so each session can shut down cleanly.
pids=$(pi_pids)
if [ -n "$pids" ]; then
  echo "Sending SIGTERM to pi processes: $(echo "$pids" | tr '\n' ' ')"
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null || true
fi

# Wait up to 10 seconds for them to exit on their own.
i=0
while [ "$i" -lt 10 ]; do
  pids=$(pi_pids)
  [ -z "$pids" ] && break
  sleep 1
  i=$((i+1))
done

# Second pass: anything still alive gets SIGKILL. No negotiation.
pids=$(pi_pids)
if [ -n "$pids" ]; then
  echo "Still alive after SIGTERM, sending SIGKILL: $(echo "$pids" | tr '\n' ' ')"
  # shellcheck disable=SC2086
  kill -9 $pids 2>/dev/null || true
fi

# Verify: wait until the count of pi processes is zero. This is the whole
# point of the script; do not restore until it is guaranteed.
i=0
while [ "$i" -lt 10 ]; do
  pids=$(pi_pids)
  [ -z "$pids" ] && break
  sleep 1
  i=$((i+1))
done

remaining=$(pi_pids)
if [ -n "$remaining" ]; then
  echo "FATAL: pi processes still alive after SIGKILL: $(echo "$remaining" | tr '\n' ' ')"
  echo "FATAL: not running the restore; kill them manually first."
  exit 1
fi
echo "All pi processes are dead."

# --- Restore ----------------------------------------------------------------
# Every topic window's pane 0 is now a shell (pi is gone), so the restore
# script sees "not pi" and starts `pi --continue --name TOPIC` in each.
if [ ! -d "$topics_dir" ]; then
  echo "No topics directory at $topics_dir; nothing to restore."
  exit 0
fi

exec "$restore_script"