package sidecar

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// TestSessionStoreIsPrivate checks that the session database, which holds
// the device keys, is created 0600 inside a 0700 directory.
//
// Windows has no POSIX mode bits: the file mode there is always 0666 and
// the privacy comes from the ACL of the user's profile directory. So the
// mode is only asserted where the platform has one.
func TestSessionStoreIsPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows has no POSIX file modes; the profile ACL is what keeps the store private")
	}
	dir := shortTempDir(t)
	db := filepath.Join(dir, "session.db")

	srv := New(Config{AddrFile: filepath.Join(dir, "sidecar.addr"), SessionDB: db})
	ctx := context.Background()
	if err := srv.Open(ctx); err != nil {
		t.Fatalf("open: %v", err)
	}
	defer srv.Close()

	info, err := os.Stat(db)
	if err != nil {
		t.Fatalf("stat the session database: %v", err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("the session database is %#o, want 0600", mode)
	}
	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatalf("stat the session directory: %v", err)
	}
	if mode := dirInfo.Mode().Perm(); mode != 0o700 {
		t.Fatalf("the session directory is %#o, want 0700", mode)
	}
}

// TestLinkedStateReadsTheStoreOnly checks that the linked state can be read
// without any network: the pair flow uses it to confirm that a pair produced
// a link.
func TestLinkedStateReadsTheStoreOnly(t *testing.T) {
	dir := shortTempDir(t)
	db := filepath.Join(dir, "session.db")

	srv := New(Config{AddrFile: filepath.Join(dir, "sidecar.addr"), SessionDB: db})
	ctx := context.Background()
	if err := srv.Open(ctx); err != nil {
		t.Fatalf("open: %v", err)
	}
	defer srv.Close()

	state, err := LinkedState(ctx, db)
	if err != nil {
		t.Fatalf("linked state: %v", err)
	}
	if state.Linked {
		t.Fatalf("a fresh store reports a linked device (%s)", state.DeviceID)
	}
}
