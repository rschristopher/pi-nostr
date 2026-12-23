# Architecture

The code in this repo: the relay, the `share-nostr` skill, three extensions, and the doctor scripts. Tailscale is setup, not code.

Damus and the DM extension are both clients of one mailbox. The relay stores events and never decrypts them. The DM extension is the only part that joins the mailbox to Pi.

```
Damus
  |  NIP-17, wss://<machine>.<tailnet>.ts.net
  v
tailscale serve                 configured on the machine, not code in this repo
  |
  v
relay on 127.0.0.1              mailbox, this repo
  ^
  |  NIP-17, ws://127.0.0.1:<port>
  |
DM extension                    this repo, inside the session
  |
  |  pi.sendUserMessage, then the assistant text after agent_settled
  v
Pi

share-nostr                     this repo, runs once to publish the contact
```

## Relay

A Go program in this repo. That program is the relay. [khatru](https://pkg.go.dev/fiatjaf.com/nostr/khatru) is the Go library it is built on. It is one library for writing relays, by fiatjaf, not a relay we install and not a standard. That library already implements the Nostr websocket protocol, so this repo does not. That includes checking the event id and the schnorr signature, answering filters, and replacing an older kind 0 or kind 10050 with the newest one for that pubkey. [eventstore/boltdb](https://pkg.go.dev/fiatjaf.com/nostr/eventstore/boltdb) is the library that writes the events to `~/.config/pi-nostr/relay.db`. The code we write is startup and the allowlist rule below. The program does not import Pi and does not decrypt.

On startup it reads `relay` from `config.json` and exits unless the host is `127.0.0.1`. `tailscale serve` is the door from the phone. There is no NIP-42 `AUTH`.

`RejectEvent` re-reads `acceptedPubkeys` from `config.json` on every event. That list is your public key plus each topic's public key.

| Kind | What it is | When it is stored |
| --- | --- | --- |
| 1059 | NIP-17 gift wrap | A `p` tag is on the allowlist. The author is a throwaway key and is not checked. |
| 0 | Contact profile. The name is the topic; the topic's `profile.json` may override the metadata fields | The author is on the allowlist. The newest event for that pubkey replaces the older one. |
| 10050 | Inbox relay list. It names only the public `wss://` URL | The author is on the allowlist. The newest event for that pubkey replaces the older one. The relay does not inspect the relay tag. |

Any other kind is rejected. The same event id is stored once. An event over 64 KB is rejected.

The boltdb eventstore answers a subscription with its oldest events first and stops at a per-subscription query cap, so a mailbox that grows past the cap hides every newer one: replies get stored but never returned. The relay sets the cap to 5000 events and prunes at startup and every hour (`internal/retention`). Pruning groups each accepted recipient's gift wraps by DM thread and keeps the newest 200 wraps of every thread, so a busy thread can never push another thread out of the mailbox and no DM thread is ever pruned empty. Every DM this system sends carries a visible `t` tag naming its thread — the extension stamps it on each reply and the publisher on the first message — because the relay cannot see the thread inside the ciphertext. Wraps without the tag (from Damus) form one group per recipient; a topic inbox is a single thread anyway. A stored gift wrap is only ciphertext — the keys live on the phone and in the topic directories, and Damus keeps its own copies — so deleting old wraps loses nothing the phone cannot refetch.

Tests cover one accepted gift wrap, one accepted profile, one rejected kind, and pruning.

## Extensions

Three extensions, one job each.

`extensions/set-session-name.ts` registers one tool, `set_session_name`, which calls `pi.setSessionName()`. That is how the skill sets the topic from prose: Pi has no built-in tool for the name, so this extension provides it. It never touches the relay or DMs.

`extensions/reload-runtime.ts` registers the `reload-runtime` command and the `reload_runtime` tool. The tool lets the conversation reload Pi's runtime — extensions, skills, prompts, themes, and context files — after installing updated code, without a manual `/reload`. A tool cannot reload while the agent is running, so the tool records the request and ends the run; `agent_settled` then dispatches the command, which calls `ctx.reload()`. It never touches the relay or DMs. Do not reload while a phone reply is in flight: the reload drops it.

The same extension implements reload-all. Every session watches `~/.config/pi-nostr/reload-all`; `make install` bumps that file's mtime as its last step, and each running session reloads itself when it changes, so the installed extensions and skills go live across the whole fleet with no per-window action. A session that is busy retries once its run settles; a session that starts after the bump records the new mtime and does not reload twice for it.

The DM extension is `extensions/nostr-dm-topic-sync/index.ts`, a directory because it depends on the `nostr-tools` npm package. Its name states its whole job: it syncs the Nostr DMs of one topic. Every file in this repo carries an accurate, self-documenting name; no generic names and no names taken from the repo. It loads in the session. The topic is the session's Pi session name. The extension reads that name with `pi.getSessionName()` on `session_start` and on `session_info_changed`, because the skill names the session mid-session. It also watches the `topics/` directory, because `publish-nostr-topic` writes the topic key after the session is named. When the session has no name, or the topic has no key on disk, the extension stays quiet. When the topic has a key, the extension connects to `ws://127.0.0.1:<port>` and subscribes to kind 1059 gift wraps whose `p` tag is the topic public key. It does not filter by time: a NIP-17 gift wrap carries a randomized outer timestamp, neither accurate nor in message order, so the relay cannot decide newness. The extension decides it with the topic's `seen-messages` file, the set of handled wrap ids. If the relay is unreachable, it retries the connection every 10 seconds; that retry is a reconnect delay, never a poll. A reconnect never drops an in-flight phone run: the texts collected for the running reply survive the reconnect and are published when the connection is back, and a run that settled while the relay was down has its reply published on the next connect, preceded by one line announcing it is back online, so an outage never looks like a healthy conversation. It closes the socket on `session_shutdown`. Closing the session closes the phone path.

It is a Nostr client of the local relay. One function, `readDirectMessage`, owns every inbound check: it unwraps the gift wrap with the topic bot secret, checks the NIP-17 seal, requires the rumor's pubkey to be the user pubkey from config, requires a text DM with no extra recipient. The message's timestamp is not checked: the wrap's outer timestamp is randomized, so the seen-messages set decides newness. The user's nsec stays in Damus.

Inbound:

- The mailbox pushes; the subscription stays open. Nothing is polled and no history is replayed.
- An accepted DM waits until `ctx.isIdle()` is true and no message is pending, then goes in as one `pi.sendUserMessage("[via mobile] ...")`.
- `expandPromptTemplates` stays off, so the text is literal.
- One message at a time, in order. The next waits until the run settles.
- Each delivery appends the wrap id to the topic's `seen-messages` file. Delivered means seen. That file is the single source of truth for what is new; on a reconnect the subscription resumes from it.

Outbound, on `agent_settled`:

- Publish only when this extension started the run with `sendUserMessage`, and the run was not aborted.
- Publish the assistant's text for that run, as a NIP-17 DM from the topic bot to the user, written to the local relay.
- `agent_end` is not the signal. Pi can still retry, compact, or continue after it.

The contact photo is the working indicator. When a phone message is delivered, the extension republishes the topic's kind 0 profile with an hourglass photo; when the reply is published, the topic's own photo from `profile.json` returns. An aborted run ends the hourglass too. A reply that had to wait for a dead relay keeps the hourglass until the next connect publishes it and restores.

The extension does not register a command, does not paste keystrokes, and does not subscribe to `tool_call`. Tool output stays in the pane. Lines typed at the keyboard, and Pi's replies to those lines, are not published.

## Skill

`share-nostr` is an Agent Skills directory: `SKILL.md` plus scripts. Pi puts the name and description in the prompt and loads the file when you ask for this pane on your phone. `/skill:share-nostr` loads the same file. `disable-model-invocation` stays unset. There is no separate slash command.

The topic is the session's Pi session name. The skill runs one shell script and one tool:

- `scripts/get-topic.sh` prints this session's name, taken from the last `session_info` entry in the session file, and exits 0. When the session has no name, it exits non-zero and prints instructions to ask you for a topic.
- The `set-session-name` extension's `set_session_name` tool sets the name. The skill calls it with the topic you gave in prose, then runs the script again. `pi.setSessionName()` persists a `session_info` entry to the session file at once, so the script sees it.

`publish-nostr-topic` (`cmd/publish-nostr-topic`) is a Nostr client. `make build` produces it and `make install` copies it into the skill directory as `bin/publish-nostr-topic`; the skill runs that binary and never `go run`s. The skill passes it the topic name. It connects to the relay's websocket, sends events, and exits. It does not link against the relay.

- create the topic key, or load the one already stored, mode 600
- add that public key to `acceptedPubkeys` in `config.json`
- publish kind 0, named after the topic, and kind 10050, naming only `publicUrl`. The kind 0 carries the topic's photo: `profile.json` if it has one, the `--picture` URL if given, otherwise the standing robot default
- the first time that key is created, publish one NIP-17 DM from the topic to your public key

The contact name is the topic. The body of that first DM is a summary of this Pi session. Pi writes the summary while following the skill, and the program sends that text. The program does not write the summary. Sharing the same topic again does not send a second one.

Damus already has this relay in its DM relay list. That DM is a new conversation under the topic's name. You do not paste a public key into Damus. The program does not print one.

Writing the key is what makes the extension connect. The opening DM is not a message to Pi. The extension accepts DMs from your key to the topic.

Sharing a topic that already has a key rejoins that contact. Renaming the session name makes a new topic and a new key; the old contact and its history remain.

## Tailscale

Installed on the computer and on the iPhone, same tailnet. The one-time steps are in [setup.md](setup.md).

```bash
tailscale serve --bg 443 http://127.0.0.1:<port>
```

Damus opens `wss://<machine>.<tailnet>.ts.net`. That name is this machine's MagicDNS name. It is recorded in the config below when you set the machine up. The extension reaches the relay on localhost and does not go through Tailscale.

## Config

Machine state lives in `~/.config/pi-nostr/`, outside this repo.

`config.json` holds the relay, the public URL, your pubkey, and the allowlist, and no secrets:

```json
{
  "relay": "ws://127.0.0.1:7777",
  "publicUrl": "wss://<machine>.<tailnet>.ts.net",
  "userPubkey": "<your hex pubkey>",
  "acceptedPubkeys": ["<your hex pubkey>"]
}
```

`acceptedPubkeys` is whose mail the relay keeps. It starts as your public key. The share program appends each topic's public key. The relay reads this field and never opens `topics/`.

`relay.db` is the bbolt file the relay creates. It holds ciphertext and the public profile and inbox events.

`topics/<topic>/` is one directory per topic, mode 700. It holds `key`, one line, the bot's hex secret, mode 600; `seen-messages`, one handled gift-wrap id per line, mode 600; `introduced`, an empty marker that the first summary was sent; and the optional `profile.json`, a small JSON object with any of the kind 0 metadata fields `name`, `display_name`, `about`, and `picture`. The publisher writes `profile.json` from the skill's `--picture` flag and merges its fields into the kind 0 it publishes; `picture` must be an `https://` URL. The extension and the share program read and write these. The path is not written into the skill prompt.

The user's nsec is not stored here. It stays in Damus.

## What stays local

A phone message is one turn. The assistant text of that turn goes back to that topic's contact. Tool output, keyboard lines, and Pi's replies to keyboard lines stay in the pane. A topic with no live pane receives nothing. A locked phone does not buzz. There is no push service and no public relay.
