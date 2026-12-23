// Package relay runs the private mailbox.
package relay

import (
	"context"
	"encoding/json"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/eventstore/boltdb"
	"fiatjaf.com/nostr/khatru"
	"fmt"
	"github.com/rschristopher/pi-nostr/internal/config"
	"github.com/rschristopher/pi-nostr/internal/policy"
	"github.com/rschristopher/pi-nostr/internal/retention"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// logf writes one timestamped line to the relay log.
func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "agent-to-nostr-relay: %s %s\n",
		time.Now().UTC().Format(time.RFC3339), fmt.Sprintf(format, args...))
}

// summarize describes an event for the log without dumping its content.
func summarize(event nostr.Event) string {
	var to []string
	for _, tag := range event.Tags {
		if len(tag) >= 2 && tag[0] == "p" {
			if len(to) >= 2 {
				break
			}
			to = append(to, tag[1])
		}
	}
	return fmt.Sprintf("id=%s.. kind=%d from=%s.. to=%v", event.ID.Hex()[:12], event.Kind, event.PubKey.Hex()[:12], to)
}

// Start opens the database and returns the relay handler. Call Close when it stops.
func Start(configPath, dbPath string) (*khatru.Relay, *boltdb.BoltBackend, error) {
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		return nil, nil, err
	}
	db := &boltdb.BoltBackend{Path: dbPath}
	if err := db.Init(); err != nil {
		return nil, nil, err
	}
	server := khatru.NewRelay()
	server.Info.Name = "private mailbox"
	server.Info.Description = "Private mailbox for one computer and one phone."
	// The query cap bounds how many events one subscription returns, oldest
	// first. 500 was khatru's default and too small: a busy mailbox pushed
	// old replies out of the window and Damus lost whole threads on
	// re-sync. This mailbox is one machine and one phone on a small bbolt
	// file, so the window is generous; retention keeps it from growing
	// past the cap.
	server.UseEventstore(db, maxQueryLimit)
	// Prune the mailboxes once at startup and then on a ticker. A no-since
	// subscription is answered oldest-first and stops at the query cap, so an
	// inbox that grows past the cap hides every newer event. Pruning groups
	// each recipient's gift wraps by DM thread and trims every thread back
	// under its cap, which keeps the whole mailbox inside one query without
	// ever emptying a thread. The startup pass trims a mailbox that is
	// already over a cap the moment the relay comes up.
	pruneOnce(configPath, db)
	go pruneLoop(configPath, db)
	// Log every subscription filter that arrives. On a private mailbox this
	// is a short list, and it is the only way to see what clients ask for.
	server.OnRequest = func(ctx context.Context, filter nostr.Filter) (bool, string) {
		raw, err := json.Marshal(filter)
		if err == nil {
			logf("query %s", raw)
		}
		return false, ""
	}
	server.OnEvent = func(ctx context.Context, event nostr.Event) (bool, string) {
		file, err := config.Load(configPath)
		if err != nil {
			return true, "blocked: config is unreadable"
		}
		accepted := map[string]struct{}{}
		for _, pk := range file.AcceptedPubkeys {
			accepted[pk] = struct{}{}
		}
		ok, msg := policy.Allow(event, accepted)
		if !ok {
			logf("reject %s: %s", summarize(event), msg)
			return true, msg
		}
		logf("store %s", summarize(event))
		return false, ""
	}
	return server, db, nil
}

// pruneOnce trims every accepted recipient's gift wraps per DM thread, a
// single time.
func pruneOnce(configPath string, db *boltdb.BoltBackend) {
	file, err := config.Load(configPath)
	if err != nil {
		logf("prune: config unreadable: %s", err)
		return
	}
	var filters []nostr.Filter
	for _, pk := range file.AcceptedPubkeys {
		filters = append(filters, nostr.Filter{
			Kinds: []nostr.Kind{nostr.KindGiftWrap},
			Tags:  nostr.TagMap{"p": []string{pk}},
		})
	}
	deleted, err := retention.Prune(db, filters)
	if err != nil {
		logf("prune: %s", err)
		return
	}
	if deleted > 0 {
		logf("prune: deleted %d old gift wrap(s)", deleted)
	}
}

// pruneLoop trims every accepted recipient's gift wraps per DM thread on a
// ticker, so no mailbox grows past the query cap and no thread is ever
// pruned empty. A gift wrap is only ciphertext; the keys live on the phone
// and in the topic directories, so deleting stored wraps loses nothing and
// keeps subscriptions complete.
func pruneLoop(configPath string, db *boltdb.BoltBackend) {
	for {
		time.Sleep(retentionInterval)
		pruneOnce(configPath, db)
	}
}

// retentionInterval is how often the mailbox prune runs. Mailboxes grow by a
// few messages an hour at most, so an hour is far more often than needed.
const retentionInterval = time.Hour

// maxQueryLimit is the per-subscription event cap the boltdb eventstore
// enforces: a subscription is answered oldest-first and stops here. It must
// stay above retention.MaxWrapsPerThread times the number of DM threads, so
// a full mailbox still fits inside one query window.
const maxQueryLimit = 5000

// Listen serves the relay on the address in the config. The address must be 127.0.0.1.
func Listen(configPath string) error {
	file, err := config.Load(configPath)
	if err != nil {
		return err
	}
	addr, err := config.ListenAddr(file.Relay)
	if err != nil {
		return err
	}
	dbPath := filepath.Join(filepath.Dir(configPath), "relay.db")
	server, db, err := Start(configPath, dbPath)
	if err != nil {
		return err
	}
	defer db.Close()
	fmt.Fprintf(os.Stderr, "agent-to-nostr-relay listening on %s\n", file.Relay)
	if err := http.ListenAndServe(addr, server); err != nil {
		return err
	}
	return nil
}
