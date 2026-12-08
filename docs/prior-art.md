# Prior art

The phone bridge and the private relay already exist in other projects. pi-nostr uses the sync rule from the first group and the transport from the second.

## Pi extensions that bridge a live session

These run inside the Pi process and inject phone text through Pi's message API. They use the `input`, `agent_end`, and `tool_call` hooks, and the phone talks to Telegram's bot API. pi-nostr keeps the in-process extension. It delivers with `pi.sendUserMessage`, posts the reply on `agent_settled`, and leaves `tool_call` alone. The transport is the private relay in [architecture.md](architecture.md).

| Package | How you turn it on | What it does |
| --- | --- | --- |
| [pi-telebridge](https://pi.dev/packages/pi-telebridge) | `/telegram` | Phone text becomes a user message. Final replies go back. |
| [pi-telegram-connect](https://github.com/artyom-ivanov/pi-telegram-connect) | `/telegram-connect` and a pairing code | One owner. Groups are ignored. |
| [pigram](https://github.com/jetmiky/pigram) | Installed extension | Lives and dies with the session. No separate daemon. |
| [@s8k/pi-tg](https://www.npmjs.com/package/@s8k/pi-tg) | `/tg:pair` | Long-poll from inside the TUI. The terminal stays the session. |
| [pi-braid-telegram](https://pi.dev/packages/pi-braid-telegram) | A bot token | Inline buttons for a decision. |
| [agents-over-telegram](https://pi.dev/packages/agents-over-telegram) | One bot, many labeled agents | Pi, Claude Code, Codex, and others. |

pi-nostr follows pigram and pi-tg: the extension is inside the session, the TUI stays on screen, and closing the session closes the phone path. The topic key is kept so sharing again rejoins the same contact. Turning a pane on is the `share-nostr` skill, from prose or from `/skill:share-nostr`.

## Nostr, so far used for Claude Code

Damus is the iOS client. The session work next to it replicates Claude Code, and it mirrors a whole session rather than opening one opt-in conversation per topic.

- William Casarin, September 2026: headless Claude Code sessions over a private Nostr relay, one row per session, described as end-to-end encrypted. https://x.com/damusapp/status/2105211257192353946
- Notedeck's Dave stores Claude Code sessions as Nostr events and can publish them to a private relay. The design note leaves public relays out of scope. http://git.jb55.com/notedeck/file/docs/ai-conversation-nostr-design.md.html
- AgentLink carries encrypted messages between coding agents over Nostr, including relays you run. It is agent-to-agent, not a phone DM into a live pane. https://github.com/4thtech/agentlink

pi-nostr does not replicate the Pi transcript. Damus shows one contact per topic, and only the turns that started on the phone.

## The sync rule

A Slack bridge for Claude Code sessions in tmux uses the same message rule: the phone message is delivered with a prefix, the reply to that message is posted back, and lines typed at the desk stay on the desk. That bridge also answers Claude's tool prompt from the phone. Pi runs tools on its own, and the extension does not subscribe to `tool_call`.

That bridge posts into a self-DM, so the phone has one thread with itself. A separate bot key per topic is what makes each Damus contact its own conversation. The private relay is also why those contacts do not buzz on the lock screen.
