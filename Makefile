# Build, test, and install this project.
#
# make          (default) build both Go programs into bin/ and put the
#               publisher binary where the skill expects it.
# make test     run the Go tests.
# make clean    remove build output.
# make install  build, test, then install everything: the relay binary and a
#               systemd user service that survives reboots, the share-nostr
#               skill with its built publisher binary, and both extensions.
#               The last step bumps ~/.config/pi-nostr/reload-all, which makes
#               every running Pi session reload itself, so the installed
#               extensions and skills go live fleet-wide with no per-window
#               action. Always run make install after changing the hooks.

GO := go
PREFIX := $(HOME)/.local/bin
SKILL_DIR := $(HOME)/.pi/agent/skills/share-nostr
EXT_DIR := $(HOME)/.pi/agent/extensions
UNIT_DIR := $(HOME)/.config/systemd/user
UNIT_NAME := agent-to-nostr-relay.service
UNIT := $(UNIT_DIR)/$(UNIT_NAME)

.PHONY: all build test clean install doctor

all: build

build:
	mkdir -p bin
	$(GO) build -o bin/agent-to-nostr-relay ./cmd/agent-to-nostr-relay
	$(GO) build -o bin/publish-nostr-topic ./cmd/publish-nostr-topic
	mkdir -p skills/share-nostr/bin
	cp bin/publish-nostr-topic skills/share-nostr/bin/publish-nostr-topic

test:
	$(GO) test ./...

clean:
	rm -rf bin skills/share-nostr/bin

# doctor checks the whole phone-to-Pi delivery path: relay up and listening,
# config and installed files present, topic keys in place, undelivered DMs,
# and extension activity. Run it after any rebuild or when the phone path
# feels stuck.
doctor:
	./scripts/nostr-path-doctor.sh

install: build test
	mkdir -p $(PREFIX) $(SKILL_DIR)/bin $(SKILL_DIR)/scripts $(EXT_DIR) $(UNIT_DIR)
	# Stop the running relay first: a running binary cannot be overwritten.
	-systemctl --user stop $(UNIT_NAME)
	# Relay: binary plus a systemd user service that starts at boot.
	cp bin/agent-to-nostr-relay $(PREFIX)/agent-to-nostr-relay
	printf '%s\n' \
		'[Unit]' \
		'Description=Nostr relay mailbox for Pi sessions; binds 127.0.0.1 only' \
		'' \
		'[Service]' \
		'ExecStart=$(PREFIX)/agent-to-nostr-relay' \
		'Restart=on-failure' \
		'RestartSec=3' \
		'' \
		'[Install]' \
		'WantedBy=default.target' \
		> $(UNIT)
	# Keep the service alive across reboots without a login session.
	loginctl enable-linger $(shell id -un) 2>/dev/null || true
	systemctl --user daemon-reload
	# enable for boot; restart so a re-install always runs the new binary.
	systemctl --user enable $(UNIT_NAME)
	systemctl --user restart $(UNIT_NAME)
	systemctl --user is-active --quiet $(UNIT_NAME) || {\
		systemctl --user --no-pager --full status $(UNIT_NAME); \
		echo "install: relay service is not active; something else may hold the relay port" >&2; \
		exit 1; \
	}
	# Skill: only SKILL.md, its scripts, and the built publisher binary.
	cp skills/share-nostr/SKILL.md $(SKILL_DIR)/SKILL.md
	cp skills/share-nostr/scripts/*.sh $(SKILL_DIR)/scripts/
	cp bin/publish-nostr-topic $(SKILL_DIR)/bin/publish-nostr-topic
	# Extensions. The DM extension needs its node_modules.
	@[ -d extensions/nostr-dm-topic-sync/node_modules ] || \
		(cd extensions/nostr-dm-topic-sync && npm install)
	cp extensions/set-session-name.ts $(EXT_DIR)/set-session-name.ts
	cp extensions/reload-runtime.ts $(EXT_DIR)/reload-runtime.ts
	rm -rf $(EXT_DIR)/nostr-dm-topic-sync
	cp -R extensions/nostr-dm-topic-sync $(EXT_DIR)/
	# Reload-all: bump the trigger file's mtime. Every running Pi session
	# watches it (reload-runtime extension) and reloads itself, picking up the
	# extensions and skills just installed. Sessions that are busy retry once
	# their current run settles.
	mkdir -p $(HOME)/.config/pi-nostr
	touch $(HOME)/.config/pi-nostr/reload-all
