package retention

import (
	"testing"
	"time"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/eventstore/boltdb"
)

func signedEvent(t *testing.T, kind nostr.Kind, createdAt time.Time, recipient nostr.PubKey) nostr.Event {
	t.Helper()
	key := nostr.Generate()
	event := nostr.Event{
		Kind:      kind,
		CreatedAt: nostr.Timestamp(createdAt.Unix()),
		Content:   "ciphertext",
		Tags:      nostr.Tags{{"p", recipient.Hex()}},
	}
	if err := event.Sign(key); err != nil {
		t.Fatal(err)
	}
	return event
}

func TestPruneDeletesOldestUntilUnderTheCap(t *testing.T) {
	dir := t.TempDir()
	backend := &boltdb.BoltBackend{Path: dir + "/relay.db"}
	if err := backend.Init(); err != nil {
		t.Fatal(err)
	}
	defer backend.Close()

	user := nostr.Generate()
	// Store MaxWrapsPerRecipient + 25 wraps, one minute apart, oldest first.
	base := time.Now().Add(-time.Duration(MaxWrapsPerRecipient+25) * time.Minute)
	var oldest, newest nostr.ID
	for i := 0; i < MaxWrapsPerRecipient+25; i++ {
		event := signedEvent(t, nostr.KindGiftWrap, base.Add(time.Duration(i)*time.Minute), user.Public())
		if err := backend.SaveEvent(event); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			oldest = event.ID
		}
		newest = event.ID
	}
	// A profile must survive pruning untouched.
	profile := signedEvent(t, nostr.KindProfileMetadata, base, user.Public())
	if _, err := backend.ReplaceEvent(profile); err != nil {
		t.Fatal(err)
	}

	filter := nostr.Filter{
		Kinds: []nostr.Kind{nostr.KindGiftWrap},
		Tags:  nostr.TagMap{"p": []string{user.Public().Hex()}},
	}
	deleted, err := Prune(backend, []nostr.Filter{filter})
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 25 {
		t.Fatalf("deleted = %d, want 25", deleted)
	}

	count, err := backend.CountEvents(filter)
	if err != nil {
		t.Fatal(err)
	}
	if int(count) != MaxWrapsPerRecipient {
		t.Fatalf("remaining wraps = %d, want %d", count, MaxWrapsPerRecipient)
	}

	// The newest wrap must still be queryable; the oldest must be gone.
	stillThere := false
	oldestGone := true
	for event := range backend.QueryEvents(filter, MaxWrapsPerRecipient+10) {
		if event.ID == newest {
			stillThere = true
		}
		if event.ID == oldest {
			oldestGone = false
		}
	}
	if !stillThere {
		t.Fatal("the newest wrap was deleted")
	}
	if !oldestGone {
		t.Fatal("the oldest wrap survived pruning")
	}

	// The profile is untouched.
	found := false
	for range backend.QueryEvents(nostr.Filter{Kinds: []nostr.Kind{nostr.KindProfileMetadata}}, 10) {
		found = true
	}
	if !found {
		t.Fatal("the profile was deleted")
	}
}

func TestPruneIsANoOpUnderTheCap(t *testing.T) {
	dir := t.TempDir()
	backend := &boltdb.BoltBackend{Path: dir + "/relay.db"}
	if err := backend.Init(); err != nil {
		t.Fatal(err) }
	defer backend.Close()

	user := nostr.Generate()
	base := time.Now().Add(-10 * time.Minute)
	for i := 0; i < 10; i++ {
		event := signedEvent(t, nostr.KindGiftWrap, base.Add(time.Duration(i)*time.Minute), user.Public())
		if err := backend.SaveEvent(event); err != nil {
			t.Fatal(err)
		}
	}
	filter := nostr.Filter{
		Kinds: []nostr.Kind{nostr.KindGiftWrap},
		Tags:  nostr.TagMap{"p": []string{user.Public().Hex()}},
	}
	deleted, err := Prune(backend, []nostr.Filter{filter})
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 0 {
		t.Fatalf("deleted = %d, want 0", deleted)
	}
}