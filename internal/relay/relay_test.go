package relay

import (
	"context"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"fiatjaf.com/nostr"
	"github.com/rschristopher/pi-nostr/internal/config"
	"github.com/rschristopher/pi-nostr/internal/publishtopic"
)

func TestRelayStoresTheThreeKinds(t *testing.T) {
	dir := t.TempDir()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	addr := listener.Addr().String()
	cfgPath := filepath.Join(dir, "config.json")
	user := nostr.Generate()
	file := config.File{
		Relay:           "ws://" + addr,
		PublicURL:       "wss://machine.tailnet.ts.net",
		UserPubkey:      user.Public().Hex(),
		AcceptedPubkeys: []string{user.Public().Hex()},
	}
	if err := config.Save(cfgPath, file); err != nil {
		t.Fatal(err)
	}

	server, db, err := Start(cfgPath, filepath.Join(dir, "relay.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	go http.Serve(listener, server)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client, err := nostr.RelayConnect(ctx, file.Relay, nostr.RelayOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	note := nostr.Event{Kind: nostr.KindTextNote, CreatedAt: nostr.Now(), Content: "no", PubKey: user.Public()}
	if err := note.Sign(user); err != nil {
		t.Fatal(err)
	}
	if err := client.Publish(ctx, note); err == nil {
		t.Fatal("a text note was stored")
	}

	result, err := publishtopic.Run(ctx, dir, "billing", "working on the invoice", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Created || !result.Sent {
		t.Fatalf("result = %+v", result)
	}
	again, err := publishtopic.Run(ctx, dir, "billing", "a second summary", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if again.Created || again.Sent {
		t.Fatalf("second publish = %+v", again)
	}

	foundProfile := false
	for event := range client.QueryEvents(nostr.Filter{Kinds: []nostr.Kind{nostr.KindProfileMetadata}}) {
		if strings.Contains(event.Content, `"name":"billing"`) {
			foundProfile = true
			if !strings.Contains(event.Content, "1f916.png") {
				t.Fatal("the topic profile lacks the default robot photo")
			}
		}
	}
	if !foundProfile {
		t.Fatal("the topic profile was not stored")
	}
	foundWrap := false
	for range client.QueryEvents(nostr.Filter{Kinds: []nostr.Kind{nostr.KindGiftWrap}}) {
		foundWrap = true
	}
	if !foundWrap {
		t.Fatal("the summary was not stored")
	}
}
