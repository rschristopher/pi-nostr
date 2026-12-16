# Behavior

The Nostr contact belongs to the session name, not to the pane id. The name is the join key. Damus shows that contact.

## Opt in

You say, in the Pi conversation, that you want this pane reachable from your phone. Pi loads the `share-nostr` skill from its name and description and follows it. That is the prose path. The same skill can be forced with `/skill:share-nostr`. Leave `disable-model-invocation` unset.

`scripts/get-topic.sh` prints this session's Pi name, taken from the session file. When the name is missing, the script exits non-zero and tells Pi to ask you for a topic. The skill then calls the `set_session_name` tool with your answer, and runs the script again. The Go program receives the topic as an argument. Sharing a topic that was shared before rejoins the same contact and the same key. The extension connects when the session has a name and that topic has a key on disk.

The first time a topic key is created, Pi writes a short summary of this session and the program sends it as the first DM. The Damus contact name is the topic. Sharing that topic again does not send another summary.

Closing Pi closes the phone path. The key stays on disk so the next share of that topic is the same conversation.

## Phone to the pane

A new DM from your key is delivered as a user message:

```
[via mobile] summarize
```

Delivery is `pi.sendUserMessage`, called when `ctx.isIdle()` is true and no message is pending. `expandPromptTemplates` stays off, so the body is literal text: it cannot answer a dialog on screen, and it cannot fire a slash command or a shell escape.

The message waits while Pi is busy. One at a time. The next send waits until `agent_settled`.

What is new is decided by one file per topic, `~/.config/pi-nostr/topics/<topic>/seen-messages`: the set of handled gift-wrap ids. A NIP-17 gift wrap carries a randomized outer timestamp, neither accurate nor in message order, so "newer than" cannot be decided from the event and the extension does not ask the relay to decide it. The seen set is the only reliable record. Each delivery appends the wrap id, so nothing is ever replayed. On the first connect, when there is no seen file yet, the backlog is recorded as seen and not delivered.

Only your key is accepted. The extension checks the NIP-17 seal signature and requires the rumor's pubkey to be that same key. A gift wrap that merely names your pubkey inside an unverified rumor is dropped. NIP-04 DMs and file messages are ignored. A rumor that adds another recipient is ignored.

## Pane to the phone

On `agent_settled`, the extension posts the assistant's text for a run it started with `sendUserMessage`. An aborted run is not posted. `agent_end` is not the signal. Pi can still retry, compact, or continue after it.

A phone run that settles with no assistant text still owes the phone an answer. When the run failed with a model error — an empty assistant message carrying an `errorMessage`, for example a context-size overflow — the extension sends `Error: <message>. EOL`, so the phone is told why and that the turn ended. Any other empty turn gets `EOL`. A turn is never silent. The hourglass always ends when the run settles — with the reply, the error or `EOL` marker, or nothing to send at all.

## Session controls from the phone

A message that is EXACTLY one word (case-insensitive, with or without the `[via mobile] ` prefix) is a session control instead of model input. Any other text — even a sentence containing the word — is left alone, so a normal message can never trigger a command.

Every control word is 1:1 with a slash command, and the slash command is the only implementation: the word is translated into its slash command and dispatched through Pi's command system once the current run settles. The same slash commands work when typed at the keyboard. Nothing can loop: dispatched text is a slash command, never a control word, and phone confirmations go out over the relay, never back into the agent.

- `archive` → `/archive` archives this session's topic: the command runs `scripts/archive-topic.sh <topic>` detached, which publishes an `[archived]` profile, removes the topic's pubkey from the allowlist, and moves the topic directory to `archived/`. Nothing is deleted from the relay. The phone gets `Archiving <topic> now.` first.
- `clear` and `reset` → `/clear`, which does what you would do by hand: delete the current session file, start a fresh session in the same directory, and name it after the topic so the DM extension reconnects to the same conversation. When it is done, the phone gets `Context cleared. Fresh session started.` This is the purge recovery, reachable from Damus.
- `compact` → `/compact`, a Pi built-in. It compacts the context; the recovery for a context too full to answer.
- `help` → `/help` lists the available commands. The list goes to the phone, never back into the agent.
- `reload` → `/reload`, a Pi built-in, reloading extensions, skills, prompts, themes, and context files for this session.
- `restart` → `/restart` is the nuclear option. The command hands `scripts/restart-all-pi-sessions.sh` to a detached shell and this session dies with the rest: the script kills every `pi` process on the machine, SIGTERM then SIGKILL, and waits until the count of pi processes is zero before it runs the tmux restore, so every topic comes back with `pi --continue --name TOPIC`. The phone gets `Restarting all Pi sessions now.` first. Because the command kills the session it arrived in, the kill-and-restore must run outside any Pi process; that is why it is detached. It is for when things are broken, or to force every session onto the latest code.
- `restore` → `/restore` restores tmux windows for the active topics: the command runs `scripts/restore-pi-nostr-tmux.sh` detached, which creates or updates one window per topic and starts `pi --continue --name TOPIC` into a plain shell only — it never runs over a program already running in a pane. The phone gets `Restoring tmux windows now.` first.

If the relay was down when the run settled, the reply is published on the next connect, preceded by one line announcing that the connection is back, so an outage never looks like a healthy conversation.

Tool output stays in the pane. Lines you type at the keyboard, and Pi's replies to those lines, are not posted. The extension does not subscribe to `tool_call`. Pi runs tools on its own.

## What you see on the phone

One Nostr contact per topic, named after the session name, read in Damus. Renaming the session name makes a new topic and a new contact; the old contact and its history stay.

The contact photo doubles as the working indicator. While Pi works on a phone message, the photo is an hourglass; when the reply is published, the topic's own photo returns. An aborted run ends the hourglass too. Damus picks the change up on its own within seconds.

The contact is visible while Damus is open and Tailscale is connected. A locked phone does not buzz. There is no push service in this design, because a public push server would have to read a relay that is not on the public internet.
