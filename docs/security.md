# Security

The message body has two layers.

- **Path.** WireGuard, carried by Tailscale. A network observer sees a tunnel to your tailnet, not Nostr traffic.
- **Message.** NIP-17. NIP-44 encrypts the text to your Nostr key and that topic's bot key. The outer gift wrap is signed by a throwaway key. The relay stores ciphertext.

The relay runs on this computer and binds `127.0.0.1`. The phone reaches it only through `tailscale serve`. The plaintext readers are the extension and the Pi session on this machine.

## What the layers do not cover

Both layers end on the computer that runs Pi. The extension unwraps the DM. From that moment the text is a prompt in the session.

Tailscale's coordination server learns which devices are yours and their addresses. If the phone and the computer cannot connect directly, a DERP relay carries WireGuard ciphertext. Neither can read the DM.

Damus's push service is not used. Apple learns you have Tailscale and Damus installed. It does not get the message body from this design. The cost is that a locked phone does not buzz.

NIP-17 has no ratchet. The spec's expiration tag is optional, and a relay may keep the event anyway. Someone who later has your Nostr key, or that topic's bot key, can decrypt the history still stored on your relay.

## Blast radius

An accepted phone message is you, at that Pi session. Pi runs as your user. The reachable set is whatever that user can already do without typing a password again: the home directory, an unlocked SSH agent, other machines that agent can reach, the tailnet, and git remotes.

The Nostr keys are not the prize. The session is.

A person who only learns a bot pubkey can send gift wraps. The outer signature is a random key, so the relay cannot filter on reputation, and the extension must decrypt a wrap before it knows who sent it. That can waste CPU. It does not become a command unless the seal verifies as your key.

A relay you run can drop, delay, reorder, or replay ciphertext. It cannot forge a seal. Replay is why the inbox is marked seen when the extension starts.

## Rules that ship with the extension

- The extension runs in the Pi session. The bot secret lives in `~/.config/pi-nostr/topics/<topic>/key`, mode 600, outside the repo. The skill prompt does not contain that path or any secret.
- One allowlisted pubkey: yours. Seal signature checked. Rumor pubkey must match the seal.
- NIP-04 and file messages are ignored. Extra recipients are ignored.
- Startup does not run the backlog.
- Logs record ids and lengths, not message bodies.
- Sharing a topic sends one DM to your key on this relay. The body is a summary of the session. That is the conversation Damus shows, under the topic's name. The public key is not printed for you to paste.
- Notification previews on the lock screen should stay off in iOS. This design does not send a push, and a preview of anything else Damus shows is still worth turning off.

## Later

A container or a VM around the pane can keep one topic from reading another topic's files or your SSH keys. A normal container shares the kernel. It is a wall between topics when it has no Docker socket, no extra capabilities, and no mount of your home directory. It is not a boundary against a kernel bug. That work is out of scope until the phone path itself is in place.
