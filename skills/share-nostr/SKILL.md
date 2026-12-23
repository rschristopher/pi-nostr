---
name: share-nostr
description: Share this Pi session with Damus through the private Nostr relay on this computer, create a topic for a project with no live session, archive a topic, or restore tmux windows for the active topics. Use when the user wants a session or project reachable from their phone.
---

# Share this session

The topic is this session's Pi session name. Do not create a Nostr key yourself. Do not edit the config file. Do not print a key for the user to paste into Damus.

1. Run `scripts/get-topic.sh` in this skill directory.
2. If it exits non-zero, follow the text it prints. Ask the user what the topic is, call the `set_session_name` tool with that name, and run `scripts/get-topic.sh` again. The topic is the line it prints on success.
3. Write a short summary of this session. A few sentences. Leave out secrets and credentials.
4. From the project directory, run the installed binary (absolute path). The binary records its working directory as the topic's `project-home`:

```
~/.pi/agent/skills/share-nostr/bin/publish-nostr-topic --topic "TOPIC" --summary "SUMMARY"
```

5. Profile photo. Every topic gets the robot photo by default; `--picture` replaces it. If the user wants a different photo, ask which emoji and use its Unicode codepoint: `https://github.githubassets.com/images/icons/emoji/unicode/<codepoint>.png`. Verified codepoints ready to use: robot `1f916`, bird `1f426`, fox `1f98a`, owl `1f989`, octopus `1f419`, bee `1f41d`, cat `1f431`, T-rex `1f996`, dolphin `1f42c`, bat `1f987`, brain `1f9e0`, telescope `1f52d`, rocket `1f680`. Any other emoji works the same way; derive its codepoint from the emoji's Unicode name. Always verify first: `curl -sI <url>` must show 200 and an image content type; never publish an unverified URL. To change only the photo, run the binary with `--topic` and `--picture` and no summary. The binary stores the URL with the topic and republishes the profile; Damus shows it as the contact photo.

6. Tell the user the topic name. Damus shows a conversation under that name. The first message is the summary. A later share of the same topic does not send another summary.

## Create a topic for a project with no live session

When the user wants a topic for a project directory that has no Pi session yet (for example a repo they plan to work on), confirm three things with them first: the exact directory (it must exist), the session name (typically the repo name), and a summary. If the directory is a repo, read its README.md and write the summary from it; otherwise ask the user for a generic one.

Then run:

```
./scripts/create-topic.sh NAME DIRECTORY "SUMMARY"
```

The script publishes the topic (key, allowlist entry, profile, first DM), records the directory in `project-home`, and refreshes the tmux windows. Inside tmux it also opens the topic's window with pi named NAME, so the DM extension connects on its own.

Do not report success until the result is verified. After the script exits:

1. Wait a few seconds, then check the debug log for the connection: `grep "\[NAME\] connect" ~/.config/pi-nostr/debug.log` (use the real topic name). A `connect: session name is "NAME"` line means the extension attached.
2. If there is no connect line, diagnose before telling the user anything: is the tmux window there (`tmux list-windows`), is pi running in its pane 0, is the session named (`tmux capture-pane` shows the name in the status bar)? Fix what is broken — for example send `/name NAME` to the pane — and check the log again.
3. Only when the connect line appears, tell the user the thread is live: they should see the DM from NAME in Damus and can start working. If verification fails and you cannot fix it, say exactly what is missing; do not say "it worked" on the strength of the script's exit code alone.

## Archive a topic

When the user says "archive this topic" or "archive the current topic", run:

```
./scripts/get-topic.sh
./scripts/archive-topic.sh TOPIC
```

The script updates the profile to `[archived] TOPIC` with a file cabinet photo, removes the topic from the relay allowlist, and moves the topic directory to `archived/` with a timestamp. Damus will show the archived conversation with the file cabinet photo, but no new messages can be delivered to it.

## Restore tmux windows

When the user says "restore tmux windows" or "set up tmux for my topics", run:

```
./scripts/restore-pi-nostr-tmux.sh
```

This script must be run inside tmux. It creates a tmux window for each active topic (sorted alphanumerically, starting at window 1). Window 0 is left alone. Each topic window is a 2×2 grid with all panes in the topic's `project-home` directory. The top-left pane runs `pi --continue --name TOPIC`, so the DM extension connects as soon as the window opens; the other three are plain shells. The script is idempotent: it only creates windows for topics that don't have one, and leaves existing windows and pre-existing tmux windows alone.

## Restart all Pi sessions (nuclear option)

When the user says "restart" (the one-word phone control) or "restart all Pi sessions", run:

```
setsid nohup ./scripts/restart-all-pi-sessions.sh >/tmp/restart-all.log 2>&1 &
```

This is the nuclear option, for when things are broken or to force every session onto the latest code. The script kills every `pi` process on the machine (SIGTERM, then SIGKILL for anything still alive) and waits until the count of pi processes is zero before it runs the tmux restore, so every topic comes back with `pi --continue --name TOPIC`. Window 0 is untouched.

It must be run detached, as above: this command kills the session it is running in, so the kill-and-restore cannot live inside a Pi process. Do not wait for it to finish — it outlives this session. Tell the user every session is restarting and will be back with `pi --continue` under its topic name.
