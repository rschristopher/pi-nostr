# AGENTS.md

Read [README.md](README.md), then [docs/architecture.md](docs/architecture.md), [docs/setup.md](docs/setup.md), [docs/behavior.md](docs/behavior.md), and [docs/security.md](docs/security.md) before changing anything.

This directory is the project. The GitHub repo `rschristopher/pi-nostr` is created from here. Do that before adding implementation, and do not push to any other account.

Build in the order in the README section "What to build". Do not add a container or a VM sandbox. Do not stream local terminal lines to the phone. Do not add a public relay or a push service. Opt in is the `share-nostr` skill. The prose path stays enabled. The slash form Pi provides is `/skill:share-nostr`. Do not subscribe to `tool_call`.

Build and install with the Makefile at the repository root: `make` builds, `make test` tests, `make install` installs everything and is safe to re-run (it stops the relay, replaces binaries, skill files, and extensions, and restarts the relay service). Never use `go run`; the skill calls the built `publish-nostr-topic` binary.

The Nostr relay program is `cmd/agent-to-nostr-relay`. Do not name that command `relay`. The skill publishes a topic with the `publish-nostr-topic` binary (`cmd/publish-nostr-topic`): `make build` places it in `skills/share-nostr/bin/`, and `make install` copies it into the installed skill. The skill never runs `go run`. Do not add a command named after the repo. khatru is a Go library for the Nostr websocket protocol, and bbolt is the library for storage at `~/.config/pi-nostr/relay.db`. Do not implement that protocol by hand, and do not install a separate relay. The relay binds `127.0.0.1` only and does not import Pi. Tailscale is documented in setup and is not code in this repo. The extension connects to the local relay. Damus uses the `wss://` URL.

Every file and extension carries an accurate, self-documenting name that says what it does. No generic names. No names taken from the repo. The DM extension is `extensions/nostr-dm-topic-sync/index.ts`.

Bot secrets and the user's nsec never go in this repo. Machine config, the allowlist, and topic keys live in `~/.config/pi-nostr/`. The skill prompt does not contain that path or any secret.

[docs/architecture.md](docs/architecture.md) and [docs/behavior.md](docs/behavior.md) are the spec. If a hook shape in current Pi disagrees with a doc, follow Pi's current message API, and update the doc to match the rule the user already set: prefix `[via mobile]`, deliver with `pi.sendUserMessage` while idle, post the assistant text on `agent_settled`, local typing stays local. Pi does not ask before a tool call. Do not add a yes/no prompt or relay one to the phone. Damus is the iPhone app. The project is Nostr.
