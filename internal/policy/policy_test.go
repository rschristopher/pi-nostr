package policy

import (
	"testing"

	"fiatjaf.com/nostr"
)

func TestAllow(t *testing.T) {
	user := nostr.Generate().Public()
	topic := nostr.Generate().Public()
	stranger := nostr.Generate().Public()
	accepted := map[string]struct{}{
		user.Hex():  {},
		topic.Hex(): {},
	}

	wrap := nostr.Event{
		Kind:    nostr.KindGiftWrap,
		Content: "ciphertext",
		PubKey:  stranger,
		Tags:    nostr.Tags{{"p", user.Hex()}},
	}
	if ok, msg := Allow(wrap, accepted); !ok {
		t.Fatalf("gift wrap to the user: %s", msg)
	}

	profile := nostr.Event{
		Kind:    nostr.KindProfileMetadata,
		Content: `{"name":"billing"}`,
		PubKey:  topic,
	}
	if ok, msg := Allow(profile, accepted); !ok {
		t.Fatalf("profile: %s", msg)
	}

	inbox := nostr.Event{Kind: nostr.KindDMRelayList, Content: "", PubKey: topic}
	if ok, msg := Allow(inbox, accepted); !ok {
		t.Fatalf("inbox list: %s", msg)
	}

	note := nostr.Event{Kind: nostr.KindTextNote, Content: "no", PubKey: user}
	if ok, _ := Allow(note, accepted); ok {
		t.Fatal("a text note was accepted")
	}

	other := wrap
	other.Tags = nostr.Tags{{"p", nostr.Generate().Public().Hex()}}
	if ok, _ := Allow(other, accepted); ok {
		t.Fatal("a gift wrap for a stranger was accepted")
	}
}
