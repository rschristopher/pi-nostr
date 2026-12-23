package retention

import (
	"testing"
	"time"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/eventstore/boltdb"
)

func signedEvent(t *testing.T, kind nostr.Kind, createdAt time.Time, recipient nostr.PubKey, thread string) nostr.Event {
	t.Helper()
	key := nostr.Generate()
	tags := nostr.Tags{{"p", recipient.Hex()}}
	if thread != "" {
		tags = append(tags, nostr.Tag{"t", thread})
	}
	event := nostr.Event{
		Kind:      kind,
		CreatedAt: nostr.Timestamp(createdAt.Unix()),
		Content:   "ciphertext",
		Tags:      tags,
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
	// Store MaxWrapsPerThread + 25 wraps in one thread, one minute apart,
	// oldest first.
	base := time.Now().Add(-time.Duration(MaxWrapsPerThread+25) * time.Minute)
	var oldest, newest nostr.ID
	for i := 0; i < MaxWrapsPerThread+25; i++ {
		event := signedEvent(t, nostr.KindGiftWrap, base.Add(time.Duration(i)*time.Minute), user.Public(), "billing")
		if err := backend.SaveEvent(event); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			oldest = event.ID
		}
		newest = event.ID
	}
	// A profile must survive pruning untouched.
	profile := signedEvent(t, nostr.KindProfileMetadata, base, user.Public(), "")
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
	if int(count) != MaxWrapsPerThread {
		t.Fatalf("remaining wraps = %d, want %d", count, MaxWrapsPerThread)
	}

	// The newest wrap must still be queryable; the oldest must be gone.
	stillThere := false
	oldestGone := true
	for event := range backend.QueryEvents(filter, MaxWrapsPerThread+10) {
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

// TestPruneNeverEmptiesAThread is the regression test for the bug that lost
// the govee thread: wraps are grouped per DM thread, not per recipient, so a
// thread that is over the cap cannot push another thread's wraps out of the
// mailbox. The small thread keeps every wrap; only the big thread is trimmed.
func TestPruneNeverEmptiesAThread(t *testing.T) {
	dir := t.TempDir()
	backend := &boltdb.BoltBackend{Path: dir + "/relay.db"}
	if err := backend.Init(); err != nil {
		t.Fatal(err)
	}
	defer backend.Close()

	user := nostr.Generate()
	base := time.Now().Add(-time.Duration(MaxWrapsPerThread+50) * time.Minute)

	// The "busy" thread is over the cap; the "quiet" thread has a handful of
	// wraps interleaved with it, the way real topics overlap in time.
	var quietIDs []nostr.ID
	var busyOldest nostr.ID
	for i := 0; i < MaxWrapsPerThread+50; i++ {
		busy := signedEvent(t, nostr.KindGiftWrap, base.Add(time.Duration(i)*time.Minute), user.Public(), "busy")
		if err := backend.SaveEvent(busy); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			busyOldest = busy.ID
		}
		if i%10 == 0 {
			quiet := signedEvent(t, nostr.KindGiftWrap, base.Add(time.Duration(i)*time.Minute), user.Public(), "quiet")
			if err := backend.SaveEvent(quiet); err != nil {
				t.Fatal(err)
			}
			quietIDs = append(quietIDs, quiet.ID)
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
	// Only the busy thread's excess is deleted; the quiet thread is untouched.
	if want := 50; deleted != want {
		t.Fatalf("deleted = %d, want %d", deleted, want)
	}

	quiet := nostr.TagMap{"p": []string{user.Public().Hex()}, "t": []string{"quiet"}}
	quietFilter := nostr.Filter{Kinds: []nostr.Kind{nostr.KindGiftWrap}, Tags: quiet}
	count, err := backend.CountEvents(quietFilter)
	if err != nil {
		t.Fatal(err)
	}
	if int(count) != len(quietIDs) {
		t.Fatalf("quiet thread wraps = %d, want all %d kept", count, len(quietIDs))
	}
	for _, id := range quietIDs {
		found := false
		for event := range backend.QueryEvents(nostr.Filter{IDs: []nostr.ID{id}}, 1) {
			if event.ID == id {
				found = true
			}
		}
		if !found {
			t.Fatal("a quiet thread wrap was deleted")
		}
	}

	// The busy thread's oldest wrap is gone; its newest survives.
	for event := range backend.QueryEvents(filter, MaxWrapsPerThread+100) {
		if event.ID == busyOldest {
			t.Fatal("the busy thread's oldest wrap survived")
		}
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
		event := signedEvent(t, nostr.KindGiftWrap, base.Add(time.Duration(i)*time.Minute), user.Public(), "billing")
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