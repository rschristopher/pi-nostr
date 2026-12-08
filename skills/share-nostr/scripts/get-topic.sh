#!/bin/sh
# Print this session's Pi session name, which is the topic.
# When the session has no name, exit non-zero and tell Pi what to do.
set -eu

file=${PI_SESSION_FILE:-}
if [ -z "$file" ] || [ ! -f "$file" ]; then
  echo "This Pi session has no session file, so it has no name. Ask the user for a topic. An ephemeral session cannot be named; stop and tell the user to restart the session with a name."
  exit 1
fi

name=$(grep '"type": *"session_info"' "$file" | tail -n 1 | sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' || true)
if [ -z "$name" ]; then
  echo "This session has no name. Ask the user for a topic, call the set_session_name tool with it, and run this script again."
  exit 1
fi

printf '%s\n' "$name"