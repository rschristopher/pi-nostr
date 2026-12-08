package main

import (
	"fmt"
	"os"

	"github.com/rschristopher/pi-nostr/internal/config"
	"github.com/rschristopher/pi-nostr/internal/relay"
)

func main() {
	path, err := config.Path()
	if err != nil {
		fail(err)
	}
	if err := relay.Listen(path); err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintf(os.Stderr, "agent-to-nostr-relay: %s\n", err)
	os.Exit(1)
}
