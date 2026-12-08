package publishtopic

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadProfileOverridesMissingFile(t *testing.T) {
	overrides, err := loadProfileOverrides(filepath.Join(t.TempDir(), "profile.json"))
	if err != nil {
		t.Fatalf("missing file: %v", err)
	}
	if overrides != nil {
		t.Fatalf("missing file should mean no overrides, got %v", overrides)
	}
}

func TestLoadProfileOverridesKeepsKnownFields(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "profile.json")
	if err := writeProfilePicture(path, "https://example.com/robot.png"); err != nil {
		t.Fatal(err)
	}
	overrides, err := loadProfileOverrides(path)
	if err != nil {
		t.Fatal(err)
	}
	if overrides["picture"] != "https://example.com/robot.png" {
		t.Fatalf("picture not kept: %v", overrides)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("profile.json mode = %v, want 600", info.Mode().Perm())
	}
}

func TestLoadProfileOverridesRejectsUnknownField(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "profile.json")
	if err := os.WriteFile(path, []byte(`{"banner":"https://example.com/b.png"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadProfileOverrides(path); err == nil {
		t.Fatal("unknown field should fail")
	}
}

func TestWriteProfilePictureRejectsNonHTTPS(t *testing.T) {
	path := filepath.Join(t.TempDir(), "profile.json")
	if err := writeProfilePicture(path, "http://example.com/robot.png"); err == nil {
		t.Fatal("http picture should fail")
	}
}