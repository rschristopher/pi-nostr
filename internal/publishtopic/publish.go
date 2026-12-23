// Package publishtopic is the Nostr client publish-nostr-topic runs.
package publishtopic

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/keyer"
	"fiatjaf.com/nostr/nip17"
	"github.com/rschristopher/pi-nostr/internal/config"
)

// defaultPictureURL is the robot photo a topic gets when it has no photo of
// its own. The share skill lets the user replace it with any verified emoji.
const defaultPictureURL = "https://github.githubassets.com/images/icons/emoji/unicode/1f916.png"

// Result is what a successful publish did.
type Result struct {
	Topic   string
	Created bool
	Sent    bool
}

// Run creates or reuses the topic key, publishes the contact, and sends the
// summary the first time. The topic name is passed in. A non-empty picture is
// an https:// URL stored in the topic's profile.json and shown as the kind 0
// profile photo. When updateProfileOnly is true, only the profile is published,
// no summary or inbox list.
func Run(ctx context.Context, home, topic, summary, picture string, updateProfileOnly bool) (Result, error) {
	topic, err := cleanTopic(topic)
	if err != nil {
		return Result{}, err
	}
	cfgPath := filepath.Join(home, "config.json")
	file, err := config.Load(cfgPath)
	if err != nil {
		return Result{}, err
	}
	if _, err := config.ListenAddr(file.Relay); err != nil {
		return Result{}, err
	}
	if file.PublicURL == "" {
		return Result{}, errors.New("config is missing publicUrl")
	}
	user, err := nostr.PubKeyFromHex(file.UserPubkey)
	if err != nil {
		return Result{}, fmt.Errorf("userPubkey: %w", err)
	}

	topicDir := filepath.Join(home, "topics", keyName(topic))
	keyPath := filepath.Join(topicDir, "key")
	introducedPath := filepath.Join(topicDir, "introduced")
	_, statErr := os.Stat(introducedPath)
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return Result{}, statErr
	}
	first := errors.Is(statErr, os.ErrNotExist)
	if first && strings.TrimSpace(summary) == "" {
		return Result{}, errors.New("a summary is required the first time a topic is published")
	}

	secret, created, err := loadOrCreate(keyPath)
	if err != nil {
		return Result{}, err
	}
	signer := keyer.NewPlainKeySigner(secret)
	public, err := signer.GetPublicKey(ctx)
	if err != nil {
		return Result{}, err
	}
	if err := config.Accept(cfgPath, user.Hex()); err != nil {
		return Result{}, err
	}

	// Write project-home with the current working directory.
	// This is used by the tmux restore skill to know which directory to open.
	cwd, err := os.Getwd()
	if err == nil {
		projectHomePath := filepath.Join(topicDir, "project-home")
		os.WriteFile(projectHomePath, []byte(cwd+"\n"), 0o600)
	}
	if err := config.Accept(cfgPath, public.Hex()); err != nil {
		return Result{}, err
	}

	conn, err := nostr.RelayConnect(ctx, file.Relay, nostr.RelayOptions{})
	if err != nil {
		return Result{}, fmt.Errorf("agent-to-nostr-relay: %w", err)
	}
	defer conn.Close()

	profilePath := filepath.Join(topicDir, "profile.json")
	if strings.TrimSpace(picture) != "" {
		if err := writeProfilePicture(profilePath, picture); err != nil {
			return Result{}, err
		}
	}
	overrides, err := loadProfileOverrides(profilePath)
	if err != nil {
		return Result{}, err
	}
	// Every topic has a photo: the flag or profile.json wins, and the robot
	// is the standing default for a topic with no photo of its own.
	if overrides["picture"] == "" {
		if err := writeProfilePicture(profilePath, defaultPictureURL); err != nil {
			return Result{}, err
		}
		// loadProfileOverrides returns a nil map when there is no file yet.
		if overrides == nil {
			overrides = map[string]string{}
		}
		overrides["picture"] = defaultPictureURL
	}
	if err := publishProfile(ctx, conn, signer, topic, overrides); err != nil {
		return Result{}, err
	}

	if updateProfileOnly {
		return Result{Topic: topic, Created: created, Sent: false}, nil
	}

	if err := publishInbox(ctx, conn, signer, file.PublicURL); err != nil {
		return Result{}, err
	}

	sent := false
	if first {
		if err := publishSummary(ctx, conn, signer, user, topic, summary); err != nil {
			return Result{}, err
		}
		if err := os.WriteFile(introducedPath, nil, 0o600); err != nil {
			return Result{}, err
		}
		sent = true
	}
	return Result{Topic: topic, Created: created, Sent: sent}, nil
}

func cleanTopic(topic string) (string, error) {
	topic = strings.TrimSpace(topic)
	if topic == "" || strings.ContainsAny(topic, "\n\r\t") {
		return "", errors.New("topic must be a name without newlines")
	}
	return topic, nil
}

// keyName turns a topic into a safe directory name under topics/. Topics
// come from session names, which may hold slashes and other characters that
// do not fit a path.
func keyName(topic string) string {
	safe := strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r < 0x20 || r == 0x7f {
			return '-'
		}
		return r
	}, topic)
	safe = strings.Trim(safe, ". ")
	if safe == "" {
		return "topic"
	}
	return safe
}

func loadOrCreate(path string) (nostr.SecretKey, bool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nostr.SecretKey{}, false, err
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		secret := nostr.Generate()
		if err := os.WriteFile(path, []byte(secret.Hex()+"\n"), 0o600); err != nil {
			return nostr.SecretKey{}, false, err
		}
		return secret, true, nil
	}
	if err != nil {
		return nostr.SecretKey{}, false, err
	}
	secret, err := nostr.SecretKeyFromHex(strings.TrimSpace(string(raw)))
	if err != nil {
		return nostr.SecretKey{}, false, fmt.Errorf("topic key: %w", err)
	}
	return secret, false, nil
}

// profileFields are the kind 0 metadata fields a topic's profile.json may
// set. Any other key in the file is a mistake and fails the publish.
var profileFields = []string{"name", "display_name", "about", "picture"}

// writeProfilePicture stores the picture URL in the topic's profile.json,
// mode 600 like the topic key. Other fields already in the file are kept.
func writeProfilePicture(path, picture string) error {
	if !strings.HasPrefix(picture, "https://") {
		return errors.New("picture must be an https:// URL")
	}
	fields := map[string]string{}
	if raw, err := os.ReadFile(path); err == nil {
		if err := json.Unmarshal(raw, &fields); err != nil {
			return fmt.Errorf("profile.json: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	fields["picture"] = picture
	raw, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o600)
}

// loadProfileOverrides reads the topic's profile.json, if present, and keeps
// only the known kind 0 fields. A missing file means no overrides.
func loadProfileOverrides(path string) (map[string]string, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var all map[string]string
	if err := json.Unmarshal(raw, &all); err != nil {
		return nil, fmt.Errorf("profile.json: %w", err)
	}
	for key := range all {
		known := false
		for _, field := range profileFields {
			if key == field {
				known = true
				break
			}
		}
		if !known {
			return nil, fmt.Errorf("profile.json: unknown field %q", key)
		}
	}
	overrides := map[string]string{}
	for _, field := range profileFields {
		if value, ok := all[field]; ok && strings.TrimSpace(value) != "" {
			overrides[field] = value
		}
	}
	if picture := overrides["picture"]; picture != "" && !strings.HasPrefix(picture, "https://") {
		return nil, errors.New("profile.json: picture must be an https:// URL")
	}
	return overrides, nil
}

func publishProfile(ctx context.Context, conn *nostr.Relay, signer keyer.KeySigner, topic string, overrides map[string]string) error {
	body, err := json.Marshal(map[string]string{
		"name":         topic,
		"display_name": topic,
	})
	if err != nil {
		return err
	}
	if len(overrides) > 0 {
		merged := map[string]string{
			"name":         topic,
			"display_name": topic,
		}
		for field, value := range overrides {
			merged[field] = value
		}
		body, err = json.Marshal(merged)
		if err != nil {
			return err
		}
	}
	if err != nil {
		return err
	}
	return signAndPublish(ctx, conn, signer, nostr.Event{
		Kind:      nostr.KindProfileMetadata,
		CreatedAt: nostr.Now(),
		Content:   string(body),
	})
}

func publishInbox(ctx context.Context, conn *nostr.Relay, signer keyer.KeySigner, publicURL string) error {
	return signAndPublish(ctx, conn, signer, nostr.Event{
		Kind:      nostr.KindDMRelayList,
		CreatedAt: nostr.Now(),
		Content:   "",
		Tags:      nostr.Tags{{"relay", publicURL}},
	})
}

func publishSummary(ctx context.Context, conn *nostr.Relay, signer keyer.KeySigner, user nostr.PubKey, topic, summary string) error {
	// Stamp the topic as a visible "t" tag on the gift wrap, the same way the
	// extension tags its replies. The relay's retention groups a recipient's
	// wraps into DM threads by that tag and prunes per thread, so the first
	// message of a thread is protected like every later one.
	stampThread := func(event *nostr.Event) {
		event.Tags = append(event.Tags, nostr.Tag{"t", topic})
	}
	_, toUser, err := nip17.PrepareMessage(ctx, summary, nil, signer, user, stampThread)
	if err != nil {
		return err
	}
	return publish(ctx, conn, toUser, "summary")
}

func signAndPublish(ctx context.Context, conn *nostr.Relay, signer keyer.KeySigner, event nostr.Event) error {
	if err := signer.SignEvent(ctx, &event); err != nil {
		return err
	}
	return publish(ctx, conn, event, fmt.Sprintf("kind %d", event.Kind))
}

func publish(ctx context.Context, conn *nostr.Relay, event nostr.Event, what string) error {
	pubCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := conn.Publish(pubCtx, event); err != nil {
		return fmt.Errorf("publish %s: %w", what, err)
	}
	return nil
}
