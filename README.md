# pi-nostr

Continue a local [Pi](https://github.com/earendil-works/pi) session from your phone over Nostr. [Damus](https://damus.io) is the iPhone app that sends and reads the messages.

You start a Pi session at your computer. At some point you say, in that conversation, that you want it on your phone. From then on, a message you send from Damus arrives in the session as `[via mobile] ...`, and Pi's reply comes back to the same Damus conversation. The session stays on your computer the whole time. The phone is a way back into a session you already started, not a second copy of the terminal.

The model stays where Pi already sends it. Nothing in this path is a cloud chat service or a cloud model.

**Status.** Everything is built, installed, and verified end to end: a real session was shared, phone messages were delivered and answered in order, local typing stayed local, and the hourglass working indicator was confirmed in Damus.

## What you get

You share one session. From then on:

- A message you send in that Nostr conversation is delivered into the session, prefixed `[via mobile]`, when Pi is at its prompt.
- Pi's reply to that message comes back to the same conversation. The tool trace stays in the terminal.
- What you type at the keyboard, and Pi's replies to those lines, stay on the computer.
- Later, with that session still open, you can send `summarize` from the phone. It arrives as another `[via mobile]` line, Pi runs the turn, and the reply comes back.
- While Pi works on a phone message, the contact photo is an hourglass; it returns to the topic's photo when the reply is published. Every topic gets a robot photo by default; the skill replaces it with any emoji you pick.

Each shared session is one Damus conversation. The conversation is named after the session's Pi name, and that name is the topic. Each topic has its own bot key, so Damus shows one contact per topic. Sharing again from a session with the same name rejoins the same contact. A topic with no live session receives nothing.

## Architecture

Six pieces. Five are code in this repo; Tailscale is setup, not code.

```
iPhone: Damus
  |
  |  NIP-17 direct message
  |  wss://<machine>.<tailnet>.ts.net
  v
Tailscale                     WireGuard tunnel; setup only, not code in this repo
  |
  v
Relay on 127.0.0.1            Go mailbox. Stores ciphertext, profiles, inbox lists.
  ^                           Binds localhost only. Does not decrypt. Does not know Pi exists.
  |
  |  NIP-17, ws://127.0.0.1:<port>
  |
Pi session, on your computer
  |
  +- nostr-dm-topic-sync      Extension. Moves DMs in and out of this session.
  |                           The only piece that knows Pi exists.
  +- set-session-name         Extension. One tool: sets the session name (the topic).
  |
  +- reload-runtime           Extension. Reloads Pi's runtime from the
  |                           conversation, and watches a trigger file so
  |                           make install reloads every session at once.
  |
  +- share-nostr              Skill. The opt in: names the topic, creates the
                              topic key, publishes the contact, sends the first DM.
```

| Piece | What it is | Where it lives |
| --- | --- | --- |
| Relay | Go program built on [khatru](https://pkg.go.dev/fiatjaf.com/nostr/khatru). A private mailbox: stores kind 1059 gift wraps, kind 0 profiles, and kind 10050 inbox lists for the public keys in `acceptedPubkeys`. Storage is bbolt at `~/.config/pi-nostr/relay.db`. | `cmd/agent-to-nostr-relay`, `internal/` |
| `share-nostr` skill | The opt in. You say in the conversation that you want this session on your phone; the model loads the skill and follows it. `/skill:share-nostr` loads the same skill. | `skills/share-nostr/` |
| `nostr-dm-topic-sync` extension | The phone path. Connects the session to the relay as its topic bot, delivers inbound DMs, publishes outbound replies. | `extensions/nostr-dm-topic-sync/` |
| `set-session-name` extension | One tool the skill calls to set the session name from prose. Nothing else. | `extensions/set-session-name.ts` |
| `reload-runtime` extension | The self-reload: a tool and command that reload extensions, skills, prompts, themes, and context files from the conversation, so updated code goes live without a manual `/reload`. It also watches `~/.config/pi-nostr/reload-all`; when `make install` bumps that file, every running session reloads itself. | `extensions/reload-runtime.ts` |
| Tailscale | The tunnel from the phone to the relay. `tailscale serve` gives Damus a real `wss://` certificate. | your machines; documented in [docs/setup.md](docs/setup.md) |

Machine state lives outside the repo, in `~/.config/pi-nostr/`: `config.json` (relay URL, public URL, your pubkey, the allowlist), `topics/<topic>/` (each topic's bot secret and `seen-messages` delivery record, mode 600), `relay.db`. Your nsec never goes near this computer; it stays in Damus.

## How a message moves

Both Damus and the extension are clients of one private relay. The relay is a mailbox: it stores gift wraps and never decrypts them.

Inbound, phone to session:

1. You send a DM in Damus. It is a NIP-17 gift wrap: your key encrypts the text to the topic bot's key, through `tailscale serve`, to the relay.
2. The extension, subscribed as that topic bot, unwraps it. It checks the seal signature and requires the sender to be your key.
3. When Pi is idle, the text goes in as one user message: `[via mobile] ...`. It is literal text, not a command. One at a time; the next waits for the run to settle.
4. DMs already waiting in the inbox when the extension starts are marked seen and are not delivered.

Outbound, session to phone:

1. Pi runs the turn. Tool output stays in the terminal.
2. On `agent_settled`, the extension publishes the assistant's text for that run back to the same conversation, as a NIP-17 DM from the topic bot to your key.
3. Aborted runs are not published. Runs you started at the keyboard are never published.
4. While the run works, the contact photo is an hourglass; the topic's own photo returns with the reply.

The sharing step, once per topic: the skill names the session (the topic), `publish-nostr-topic` creates or loads that topic's bot key, adds it to the allowlist, and publishes the contact profile and inbox list. The first time, Pi writes a short summary of the session and the program sends it as the first DM. Writing the key is what makes the extension connect.

## Two layers

The path is WireGuard. A network observer sees a Tailscale tunnel, not a Nostr session.

Inside the tunnel the chat is a NIP-17 direct message. The text is encrypted to your Nostr key and that topic's bot key. The relay runs on your computer.

Both layers end on that computer. The extension has to read the text to give it to Pi. The encryption protects the path. It does not protect you from the session itself.

There is no lock-screen alert. Damus's push service is on the public internet and cannot see a relay that only exists on your tailnet. Open Damus with Tailscale connected and the conversation is there.

Details and the remaining blast radius: [docs/security.md](docs/security.md).

## Bounds

The phone gets the assistant text of a turn that started on the phone. Local typing, Pi's replies to local typing, and tool output stay in the terminal. A shared session is still your user on that computer. A container or a VM around a topic is later work.

Other phone bridges and other Nostr session tools are compared in [docs/prior-art.md](docs/prior-art.md).

## Setup

Prerequisites, the one-time Tailscale and Damus steps, and how a session is shared: [docs/setup.md](docs/setup.md).

Components and the config directory, in full: [docs/architecture.md](docs/architecture.md).

The message rules: [docs/behavior.md](docs/behavior.md).

## Build and install

Use the Makefile from the repository root. Never run the programs with `go run`; the skill calls a built binary.

- `make` (default) or `make build`: build both Go programs into `bin/` and place `publish-nostr-topic` where the skill expects it (`skills/share-nostr/bin/`).
- `make test`: run the Go tests.
- `make doctor`: check the whole phone-to-Pi path — relay up and listening, config and installed files present, topic keys, undelivered DMs, extension activity — and print one PASS, WARN, or FAIL line per check. Diagnostic only.
- `make clean`: remove build output.
- `make install`: build, test, then install everything. It stops the relay service first (a running binary cannot be overwritten), installs the relay binary to `~/.local/bin` and the `agent-to-nostr-relay.service` systemd user unit, enables it at boot with linger so it survives reboots, restarts it, installs the `share-nostr` skill (SKILL.md, scripts, and the built publisher binary only) into `~/.pi/agent/skills/share-nostr/`, and installs both extensions into `~/.pi/agent/extensions/`. Its last step bumps `~/.config/pi-nostr/reload-all`, which makes every running Pi session reload itself, so the new extensions and skills go live fleet-wide. It is safe to re-run: every re-run rebuilds, replaces all files, restarts the relay, and reloads the sessions. After changing the hooks, always run `make install`; it is what makes the change live.

## What to build

1. Done. A Go relay in this repo. khatru is a Go library for the Nostr websocket protocol, and bbolt is the library that stores events in `~/.config/pi-nostr/relay.db`. The relay binds `127.0.0.1` and keeps kind 1059, kind 0, and kind 10050 for the public keys in `acceptedPubkeys`. `tailscale serve` is how the phone reaches it.
2. Done. A Pi skill named `share-nostr`: `SKILL.md` plus scripts. You say in the conversation that you want this session on your phone, the model loads the skill, and it follows the instructions. `/skill:share-nostr` loads the same skill. The topic is the session's Pi name. When the session has no name, the skill asks you and sets it from prose with the `set_session_name` tool. The scripts create or load that topic's key, and publish the contact name and a kind 10050 list that names only this relay. The first time the key is created, Pi writes a summary of the session and the program sends it as the first DM. The Damus name for that conversation is the topic. Writing the key is what makes the extension connect.
3. Done. Inbound delivery. New DMs from your key only. The seal signature is checked. The text is delivered with `pi.sendUserMessage` and the prefix when Pi is idle. What is new is decided by each topic's `seen-messages` file: a NIP-17 gift wrap's randomized outer timestamp cannot order messages, so the extension tracks handled wrap ids instead, appending one per delivery.
4. Done. Outbound delivery. On `agent_settled`, post the assistant text only for a run this extension started from a phone message.
5. Done. One real session: shared it, sent `summarize` and arithmetic from the phone, confirmed the replies land in order, and confirmed local typing stays local. The hourglass working indicator was verified in Damus.

## License

Apache 2.0. See [LICENSE](LICENSE).