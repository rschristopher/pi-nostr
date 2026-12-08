// Package config reads the machine config outside this repo.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// File is ~/.config/pi-nostr/config.json. It holds no secrets.
type File struct {
	Relay           string   `json:"relay"`
	PublicURL       string   `json:"publicUrl"`
	UserPubkey      string   `json:"userPubkey"`
	AcceptedPubkeys []string `json:"acceptedPubkeys"`
}

// Dir is the config directory. PI_NOSTR_HOME overrides it in tests.
func Dir() (string, error) {
	if home := os.Getenv("PI_NOSTR_HOME"); home != "" {
		return home, nil
	}
	user, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(user, ".config", "pi-nostr"), nil
}

// Path is the config file path.
func Path() (string, error) {
	dir, err := Dir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "config.json"), nil
}

// Load reads the config file.
func Load(path string) (File, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return File{}, err
	}
	var file File
	if err := json.Unmarshal(raw, &file); err != nil {
		return File{}, fmt.Errorf("config: %w", err)
	}
	file.UserPubkey = strings.ToLower(strings.TrimSpace(file.UserPubkey))
	for i, pk := range file.AcceptedPubkeys {
		file.AcceptedPubkeys[i] = strings.ToLower(strings.TrimSpace(pk))
	}
	return file, nil
}

// Save writes the config file by renaming a temp file in the same directory.
func Save(path string, file File) error {
	raw, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Accept adds a public key to acceptedPubkeys if it is not already there.
func Accept(path, pubkey string) error {
	pubkey = strings.ToLower(strings.TrimSpace(pubkey))
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX); err != nil {
		return err
	}
	defer unix.Flock(int(lock.Fd()), unix.LOCK_UN)

	file, err := Load(path)
	if err != nil {
		return err
	}
	for _, have := range file.AcceptedPubkeys {
		if have == pubkey {
			return nil
		}
	}
	file.AcceptedPubkeys = append(file.AcceptedPubkeys, pubkey)
	return Save(path, file)
}

// ListenAddr checks that the relay URL is ws://127.0.0.1:<port> and returns host:port.
func ListenAddr(relayURL string) (string, error) {
	parsed, err := url.Parse(relayURL)
	if err != nil {
		return "", fmt.Errorf("relay url: %w", err)
	}
	if parsed.Scheme != "ws" || parsed.Hostname() != "127.0.0.1" || parsed.Port() == "" {
		return "", errors.New("relay url must be ws://127.0.0.1:<port>")
	}
	return parsed.Host, nil
}
