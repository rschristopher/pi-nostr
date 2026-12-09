#!/bin/sh
# Create a new topic for a project directory that has no Pi session yet.
# Usage: create-topic.sh <name> <directory> <summary>
#
# Publishes the topic (key, allowlist entry, profile, first DM) with the
# publisher binary, records the project directory in project-home, and
# refreshes the tmux windows. Later, opening pi in that directory with a
# session named <name> brings the phone path live.
set -eu

name="$1"
dir="$2"
summary="$3"

if [ -z "$name" ] || [ -z "$dir" ] || [ -z "$summary" ]; then
  echo "Usage: $0 <name> <directory> <summary>"
  exit 1
fi

# Resolve the directory to an absolute path.
case "$dir" in
  /*) ;;
  *) dir="$PWD/$dir" ;;
esac

if [ ! -d "$dir" ]; then
  echo "Directory does not exist: $dir"
  exit 1
fi

config_dir="${PI_NOSTR_HOME:-$HOME/.config/pi-nostr}"
script_dir=$(cd "$(dirname "$0")" && pwd)
publisher="$script_dir/../bin/publish-nostr-topic"

if [ ! -x "$publisher" ]; then
  echo "Publisher binary not found at $publisher"
  exit 1
fi

# Refuse if the topic already exists.
if [ -d "$config_dir/topics/$name" ]; then
  echo "Topic $name already exists in $config_dir/topics/"
  exit 1
fi

# Publish: creates the topic key, the allowlist entry, the profile, and the
# first DM. The publisher needs a summary the first time a topic is published.
"$publisher" --topic "$name" --summary "$summary"

# Record the project directory. The publisher writes project-home from its
# own working directory, which is not the project directory here, so
# overwrite it with the directory this topic was created for.
printf '%s\n' "$dir" > "$config_dir/topics/$name/project-home"
chmod 600 "$config_dir/topics/$name/project-home"

echo "Topic $name created for $dir"

# Refresh the tmux windows when running inside tmux.
if [ -n "${TMUX:-}" ]; then
  "$script_dir/restore-pi-nostr-tmux.sh"
else
  echo "Not inside tmux; run restore-pi-nostr-tmux.sh later to create the window."
fi