# Setup

One computer runs Pi. One iPhone runs Damus. Both are on the same Tailscale network. The relay, the extension, and the skill are the pieces in this repo. Tailscale is already on the machine. The steps below are the ones you do by hand, once. The component split is in [architecture.md](architecture.md).

## You need

- Pi (`@earendil-works/pi-coding-agent`) on the computer, already able to reach whatever model you use.
- The `set-session-name` extension, installed in `~/.pi/agent/extensions/`. The `share-nostr` skill uses the session's name as the topic and sets it from prose with the `set_session_name` tool.
- Tailscale on that computer and on the iPhone, logged into the same tailnet.
- Damus 1.18 or later on the iPhone. That is the release that sends NIP-17 DMs. Older Damus speaks a different DM format. Leave that older format off.
- `tailscale serve`, so Damus can open `wss://` with a normal certificate. A self-signed certificate on a raw `100.x` address is a likely rejection.

## Once on the computer

1. Confirm the computer is on the tailnet: `tailscale status`.
2. Note its MagicDNS name. It looks like `<machine>.<tailnet>.ts.net`.
3. Create `~/.config/pi-nostr/config.json` with the local relay URL, that `wss://` URL, your hex pubkey, and `acceptedPubkeys` set to that same pubkey. This directory is outside the repo. The fields are in [architecture.md](architecture.md).
4. From the repository root, run `make install`. It builds and tests both programs, installs the relay binary to `~/.local/bin` and runs it as the systemd user service `agent-to-nostr-relay.service`, which survives reboots. The relay reads `config.json`, binds `127.0.0.1` on that port, and writes `~/.config/pi-nostr/relay.db`. The same target installs the `share-nostr` skill with its built `publish-nostr-topic` binary and both extensions. `make build`, `make test`, and `make clean` are available for development.

   The last step of `make install` bumps `~/.config/pi-nostr/reload-all`. Every running Pi session watches that file (the `reload-runtime` extension) and reloads itself when it changes, so the installed extensions and skills go live across the whole fleet with no per-window action. A session that is busy retries once its run settles. Always run `make install` after changing the hooks; it is the deterministic way to make an installed change live.
5. `make install` also installs both extensions into `~/.pi/agent/extensions/`. The DM extension keeps its `node_modules` directory. Pi loads both in every session.
6. Put that port behind Tailscale so Damus has a real certificate:

   ```bash
   tailscale serve --bg 443 http://127.0.0.1:<relay-port>
   ```

   Damus uses `wss://<machine>.<tailnet>.ts.net`. The extension uses `ws://127.0.0.1:<relay-port>`.

The relay reads `acceptedPubkeys` from that config. It stores gift wraps for those recipients, kind 0 profiles that name the contacts, and each topic's kind 10050 list.

## Once on the iPhone

1. Install Tailscale and join the same tailnet. The conversation is unreachable until this is up.
2. In Damus, open the side menu (swipe in from the left edge of the timeline) and tap "Relays". There is no Relays item under Settings in current Damus. Add `wss://<machine>.<tailnet>.ts.net` to that list. Then force-quit Damus and reopen it so it re-syncs its relay lists.
3. With Tailscale connected, open Damus. A shared topic arrives as a DM on this relay. The conversation name is the topic. The first message is a summary of that Pi session. You do not paste a public key.

Each bot publishes a kind 10050 list that names only this relay. The extension publishes replies only there. Your other DMs are untouched.

## Each session you want on the phone

The extension is installed in Pi and loads with the session. It stays quiet until this pane's topic has a key.

In the Pi conversation, say that you want this pane on your phone. Pi loads the `share-nostr` skill and follows it. `/skill:share-nostr` loads the same skill. The scripts will:

- use the session's Pi name as the topic, or ask you and set it with the `set_session_name` tool when it has no name
- create a bot key for that topic, or load the one already stored
- name the Nostr contact after the topic
- rejoin the same contact if you share that topic again later

The topic state is written to `~/.config/pi-nostr/topics/<topic>/`: `key` (the bot secret, mode 600), `seen-messages` (the delivered wrap ids), and `introduced`. It is outside the repo. Plaintext messages are not written to a log.

## Check

With Tailscale up, send a line from that contact in Damus. It shows up in the pane as `[via mobile] ...` when Pi is at its prompt, and Pi's reply shows up in Damus.

With Tailscale down, the send fails. There is no other mailbox.

Type a line in the pane. Damus does not gain a copy.

Close the session. That topic receives nothing until a session with that name is open and you share it again. The contact and its history remain.

## Check the whole path with make doctor

`make doctor` (from the repository root) checks the entire phone-to-Pi delivery path and prints one PASS, WARN, or FAIL line per check: the config file, the relay service and its listening port, the installed skill and extension files, a key for every topic, a live relay probe, any DM wraps the extension never delivered, and how recently the extension last wrote its debug log. Required checks exit nonzero; warnings do not. Run it after any rebuild, or whenever the phone path feels stuck. It is diagnostic only and changes nothing.
