// Package retention trims the relay mailbox per DM thread so no thread is
// ever pruned empty. The boltdb eventstore answers a subscription with its
// oldest events first and stops at the relay's max query limit (5000), so a
// mailbox that accumulates too many gift wraps hides every newer one —
// replies get stored but never returned.
//
// Every DM this system sends carries a "t" tag naming its thread (the topic
// name). Damus-created wraps have no such tag, but they are addressed to the
// topic's own key, so each topic inbox is one thread anyway. Prune therefore
// groups each recipient's wraps by that tag and keeps the newest
// MaxWrapsPerThread of every group: a thread with messages always keeps at
// least one, so its DM thread stays alive on the phone no matter how busy
// the other threads are. A stored gift wrap is only ciphertext: the keys live
// on the phone and in the topic directories, and Damus keeps its own copies,
// so deleting old wraps loses nothing. This package deletes gift wraps and
// never touches anything else.
package retention

import (
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/eventstore"
)

// MaxWrapsPerThread is how many of one thread's gift wraps are kept. Every
// thread that has messages keeps at least one — in fact up to this many of
// its newest — so pruning can never empty a DM thread. The per-recipient
// total is bounded by MaxWrapsPerThread times the number of threads, which
// stays under the relay's max query limit (5000) for any realistic mailbox.
const MaxWrapsPerThread = 200

// threadTag is the tag name senders use to name a wrap's DM thread. Only
// wraps this system sends carry it; Damus-created wraps do not.
const threadTag = "t"

// Prune keeps the newest MaxWrapsPerThread gift wraps of every DM thread in
// filters and deletes the older ones. It returns the number of events
// deleted. Only kind 1059 is ever a candidate; profiles and inbox lists are
// left alone.
//
// Wraps are grouped by their "t" tag; wraps without one form their own group
// (a topic inbox, which is a single thread). Within every group the newest
// wraps survive, so a thread is never pruned to zero while it has messages.
//
// QueryEvents with a limit only ever returns part of a mailbox, so the whole
// mailbox is collected with a generous scan limit before the grouping and
// sorting decide which wraps are the oldest.
func Prune(backend eventstore.Store, filters []nostr.Filter) (int, error) {
	deleted := 0
	for _, filter := range filters {
		type wrap struct {
			id        nostr.ID
			createdAt nostr.Timestamp
			thread    string
		}
		// thread name -> that thread's wraps, oldest first within the group
		groups := map[string][]wrap{}
		// Scan generously: a bounded query only ever returns part of the
		// mailbox, so the whole mailbox must be collected before the sort can
		// decide which wraps are the oldest. The scan limit must exceed the
		// per-thread cap times the number of threads with room to spare.
		for event := range backend.QueryEvents(filter, MaxWrapsPerThread*50) {
			if event.Kind != nostr.KindGiftWrap {
				continue
			}
			thread := threadOf(event)
			groups[thread] = append(groups[thread], wrap{id: event.ID, createdAt: event.CreatedAt, thread: thread})
		}
		for _, wraps := range groups {
			// Oldest first; delete from the front until the group is under
			// the cap. Every group keeps its newest MaxWrapsPerThread, so no
			// thread is ever pruned empty.
			for i := 1; i < len(wraps); i++ {
				for j := i; j > 0 && wraps[j].createdAt < wraps[j-1].createdAt; j-- {
					wraps[j], wraps[j-1] = wraps[j-1], wraps[j]
				}
			}
			excess := len(wraps) - MaxWrapsPerThread
			for i := 0; i < excess; i++ {
				if err := backend.DeleteEvent(wraps[i].id); err != nil {
					return deleted, err
				}
				deleted++
			}
		}
	}
	return deleted, nil
}

// threadOf returns the wrap's thread name from its "t" tag. Wraps without
// one belong to the empty-named group: a topic inbox is a single thread.
func threadOf(event nostr.Event) string {
	for _, tag := range event.Tags {
		if len(tag) >= 2 && tag[0] == threadTag {
			return tag[1]
		}
	}
	return ""
}