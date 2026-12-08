// Package policy is the relay's storage rule.
package policy

import (
	"encoding/json"
	"strings"

	"fiatjaf.com/nostr"
)

const maxEventBytes = 64 * 1024

// Allow reports whether the relay stores this event.
// accepted holds lowercase hex public keys.
func Allow(event nostr.Event, accepted map[string]struct{}) (bool, string) {
	raw, err := json.Marshal(event)
	if err != nil {
		return false, "blocked: unreadable event"
	}
	if len(raw) > maxEventBytes {
		return false, "blocked: event is over 64KB"
	}
	switch event.Kind {
	case nostr.KindGiftWrap:
		for _, tag := range event.Tags {
			if len(tag) >= 2 && tag[0] == "p" && contains(accepted, tag[1]) {
				return true, ""
			}
		}
		return false, "blocked: gift wrap recipient is not accepted"
	case nostr.KindProfileMetadata, nostr.KindDMRelayList:
		if contains(accepted, event.PubKey.Hex()) {
			return true, ""
		}
		return false, "blocked: author is not accepted"
	default:
		return false, "blocked: kind is not stored"
	}
}

func contains(accepted map[string]struct{}, pubkey string) bool {
	_, ok := accepted[strings.ToLower(strings.TrimSpace(pubkey))]
	return ok
}
