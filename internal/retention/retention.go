// Package retention trims the relay mailbox so no inbox grows past the
// query cap. The boltdb eventstore answers a subscription with its oldest
// events first and stops at the relay's max query limit (500), so a mailbox
// that accumulates more than 500 gift wraps hides every newer one — replies
// get stored but never returned. A stored gift wrap is only ciphertext: the
// keys live on the phone and in the topic directories, so deleting old wraps
// loses nothing. This package deletes gift wraps per recipient until each
// mailbox is back under a safe count, and never touches anything else.
package retention

import (
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/eventstore"
)

// MaxWrapsPerRecipient is the count a single recipient's gift wraps are kept
// under. It must stay below the relay's max query limit (5000) so a fresh
// no-since subscription always returns the whole mailbox, newest included.
// 2000 covers a very active topic for months; the relay prunes old wraps
// because they are only ciphertext and the phone keeps its own copies.
const MaxWrapsPerRecipient = 2000

// Prune deletes the oldest gift wraps addressed to each recipient in
// filters, until every recipient has at most MaxWrapsPerRecipient stored.
// It returns the number of events deleted. Only kind 1059 is ever a
// candidate; profiles and inbox lists are left alone.
//
// QueryEvents with a limit walks the index newest-first, so the collected
// ids are sorted by created_at before the oldest ones are deleted.
func Prune(backend eventstore.Store, filters []nostr.Filter) (int, error) {
	deleted := 0
	for _, filter := range filters {
		type wrap struct {
			id        nostr.ID
			createdAt nostr.Timestamp
		}
		var wraps []wrap
		// Scan generously: a bounded query only ever returns the newest wraps,
		// so the whole mailbox must be collected before the sort can decide
		// which are the oldest. The scan limit must exceed the cap with room
		// to spare so the excess is always visible.
		for event := range backend.QueryEvents(filter, MaxWrapsPerRecipient*5) {
			if event.Kind != nostr.KindGiftWrap {
				continue
			}
			wraps = append(wraps, wrap{id: event.ID, createdAt: event.CreatedAt})
		}
		// Oldest first; delete from the front until under the cap.
		for i := 1; i < len(wraps); i++ {
			for j := i; j > 0 && wraps[j].createdAt < wraps[j-1].createdAt; j-- {
				wraps[j], wraps[j-1] = wraps[j-1], wraps[j]
			}
		}
		excess := len(wraps) - MaxWrapsPerRecipient
		for i := 0; i < excess; i++ {
			if err := backend.DeleteEvent(wraps[i].id); err != nil {
				return deleted, err
			}
			deleted++
		}
	}
	return deleted, nil
}