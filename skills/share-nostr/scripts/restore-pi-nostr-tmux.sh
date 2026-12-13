#!/bin/sh
# Restore tmux windows for all active Nostr topics.
# Each topic directory under ~/.config/pi-nostr/topics/ becomes one window.
# Window 0 is left alone. Topic windows start at window 1, sorted alphanumerically.
# Each window is a 2x2 grid: top-left runs `pi --continue --name TOPIC`,
# others are shells.
# All panes are in the topic's project-home directory.
set -eu

config_dir="${PI_NOSTR_HOME:-$HOME/.config/pi-nostr}"
topics_dir="$config_dir/topics"

# Check that we're in tmux.
if [ -z "${TMUX:-}" ]; then
  echo "This script must be run inside tmux."
  exit 1
fi

# Check that the topics directory exists.
if [ ! -d "$topics_dir" ]; then
  echo "No topics directory at $topics_dir"
  exit 0
fi

# Get the list of topics, sorted.
topics=$(cd "$topics_dir" && ls -1 2>/dev/null | sort || true)

if [ -z "$topics" ]; then
  echo "No active topics."
  exit 0
fi

created=0
updated=0
skipped=0

# Create or update a window for each topic.
for topic in $topics; do
  topic_dir="$topics_dir/$topic"
  
  # Read the project-home file.
  if [ ! -f "$topic_dir/project-home" ]; then
    echo "Skipping $topic: no project-home file"
    skipped=$((skipped+1))
    continue
  fi
  
  project_home=$(cat "$topic_dir/project-home")
  
  if [ ! -d "$project_home" ]; then
    echo "Skipping $topic: directory $project_home does not exist"
    skipped=$((skipped+1))
    continue
  fi
  
  # Check if any window already has pane 0 in this topic's directory.
  existing_window=$(tmux list-windows -F '#I:#{pane_current_path}' | grep ":$project_home$" | cut -d: -f1 | head -1 || true)
  
  if [ -n "$existing_window" ]; then
    # Window exists. Make sure pane 0 is running pi --continue.
    pane0_cmd=$(tmux list-panes -t "$existing_window" -F '#{pane_index}:#{pane_current_command}' | grep '^0:' | cut -d: -f2 || true)
    
    if [ "$pane0_cmd" = "pi" ]; then
      echo "Window $existing_window ($topic) already up to date"
    elif [ "$pane0_cmd" = "bash" ] || [ -z "$pane0_cmd" ]; then
      # Pane 0 is a plain shell (or empty). Start pi --continue in it. Any
      # other program - grok, make, ssh, an editor - is left alone: this
      # script only ever puts pi into a shell, never over a running program.
      tmux send-keys -t "$existing_window.0" "cd '$project_home' && pi --continue --name '$topic'" C-m
      updated=$((updated+1))
      echo "Updated window $existing_window ($topic): started pi --continue"
    else
      echo "Skipped window $existing_window ($topic): pane 0 is running '$pane0_cmd', not a shell"
      skipped=$((skipped+1))
    fi
  else
    # Create a new window.
    tmux new-window -n "$topic" -c "$project_home"
    new_window=$(tmux display-message -p '#I')
    
    # Split into 2x2 grid: vertical split first, then horizontal on both panes.
    tmux split-window -v -t "$new_window" -c "$project_home"
    tmux select-pane -t "$new_window.0"
    tmux split-window -h -t "$new_window.0" -c "$project_home"
    tmux select-pane -t "$new_window.2"
    tmux split-window -h -t "$new_window.2" -c "$project_home"
    
    # Start pi in pane 0 (top-left), named after the topic so the DM
    # extension connects as soon as the window opens.
    tmux send-keys -t "$new_window.0" "pi --continue --name '$topic'" C-m
    created=$((created+1))
    echo "Created window $new_window ($topic)"
  fi
done

echo "Done. Created $created, updated $updated, skipped $skipped."