package sidecar

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// TestSessionStoreIsPrivate proves a freshly created session database is
// private to the user: the file holds the device keys.
func TestSessionStoreIsPrivate(t *testing.T) {
	dir := shortTempDir(t)
	db := filepath.Join(dir, "session.db")
	srv := New(Config{SocketPath: filepath.Join(dir, "s.sock"), SessionDB: db})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	defer srv.Close()

	if mode := fileMode(t, db); mode != 0o600 {
		t.Fatalf("session.db mode %o, expected 600", mode)
	}
	if mode := fileMode(t, dir); mode != 0o700 {
		t.Fatalf("session directory mode %o, expected 700", mode)
	}
}

// TestSessionStoreTightensExistingFile proves the sidecar tightens a session
// database that was created world readable (the state the owner found).
func TestSessionStoreTightensExistingFile(t *testing.T) {
	dir := shortTempDir(t)
	db := filepath.Join(dir, "session.db")

	first := New(Config{SocketPath: filepath.Join(dir, "s.sock"), SessionDB: db})
	if err := first.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	first.Close()

	if err := os.Chmod(db, 0o644); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatalf("chmod dir: %v", err)
	}

	second := New(Config{SocketPath: filepath.Join(dir, "s.sock"), SessionDB: db})
	if err := second.Open(context.Background()); err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer second.Close()

	if mode := fileMode(t, db); mode != 0o600 {
		t.Fatalf("session.db mode %o after reopen, expected 600", mode)
	}
	if mode := fileMode(t, dir); mode != 0o700 {
		t.Fatalf("session directory mode %o after reopen, expected 700", mode)
	}
}

// TestLinkedStateReportsNoDevice proves the link check reads the store: an
// empty store has no linked device.
func TestLinkedStateReportsNoDevice(t *testing.T) {
	dir := shortTempDir(t)
	db := filepath.Join(dir, "session.db")
	state, err := LinkedState(context.Background(), db)
	if err != nil {
		t.Fatalf("linked state: %v", err)
	}
	if state.Linked {
		t.Fatalf("expected no linked device in a fresh store: %+v", state)
	}
}

func fileMode(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	return info.Mode().Perm()
}
