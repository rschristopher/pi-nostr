package main

import (
	"context"
	"fmt"
	"os"

	"flag"

	"github.com/rschristopher/pi-nostr/internal/config"
	"github.com/rschristopher/pi-nostr/internal/publishtopic"
)

func main() {
	flag.CommandLine.Init("publish-nostr-topic", flag.ExitOnError)
	topic := flag.String("topic", "", "topic name")
	summary := flag.String("summary", "", "summary sent the first time this topic is published")
	picture := flag.String("picture", "", "https:// URL stored as the topic's profile photo")
	updateProfileOnly := flag.Bool("update-profile-only", false, "publish only the profile, no summary or inbox list")
	flag.Parse()
	if *topic == "" {
		fail(fmt.Errorf("pass --topic"))
	}
	home, err := config.Dir()
	if err != nil {
		fail(err)
	}
	result, err := publishtopic.Run(context.Background(), home, *topic, *summary, *picture, *updateProfileOnly)
	if err != nil {
		fail(err)
	}
	if result.Sent {
		fmt.Printf("published %s\nsent the summary\n", result.Topic)
		return
	}
	fmt.Printf("published %s\n", result.Topic)
}

func fail(err error) {
	fmt.Fprintf(os.Stderr, "publish-nostr-topic: %s\n", err)
	os.Exit(1)
}
