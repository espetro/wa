package sidecar

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestSidecarRecreatesVanishedSocket is the regression test for the failure
// the owner hit: the socket file was unlinked under a live listener (macOS
// purges the per-user temp directory), so both processes looked alive while
// nothing could reach the sidecar any more.
//
// The sidecar owns its socket path: when the file disappears, it has to
// re-create the listener at the same path and keep serving.
func TestSidecarRecreatesVanishedSocket(t *testing.T) {
	dir := shortTempDir(t)
	sock := filepath.Join(dir, "s.sock")
	srv := New(Config{
		SocketPath: sock,
		SessionDB:  filepath.Join(dir, "session.db"),
		// A short interval keeps the test fast; production uses the default.
		WatchdogInterval: 100 * time.Millisecond,
	})
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("the sidecar must answer on its socket: %v", err)
	}
	_ = c.Close()

	// The socket file disappears under the live listener.
	if err := os.Remove(sock); err != nil {
		t.Fatalf("remove socket: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		c, err := net.Dial("unix", sock)
		if err == nil {
			_ = c.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the sidecar did not re-create its socket %s: %v", sock, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// TestSidecarKeepsServingAfterSocketVanished proves the recovered listener
// speaks the protocol, not just that the path exists again.
func TestSidecarKeepsServingAfterSocketVanished(t *testing.T) {
	dir := shortTempDir(t)
	sock := filepath.Join(dir, "s.sock")
	srv := New(Config{
		SocketPath:        sock,
		SessionDB:         filepath.Join(dir, "session.db"),
		WatchdogInterval: 100 * time.Millisecond,
	})
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	if err := os.Remove(sock); err != nil {
		t.Fatalf("remove socket: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for {
		c, err := net.Dial("unix", sock)
		if err == nil {
			_ = c.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the sidecar did not re-create its socket %s: %v", sock, err)
		}
		time.Sleep(50 * time.Millisecond)
	}

	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial after recovery: %v", err)
	}
	defer c.Close()
	if err := c.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Write([]byte("{\"id\":1,\"method\":\"status\"}\n")); err != nil {
		t.Fatalf("write: %v", err)
	}
	buf := make([]byte, 512)
	n, err := c.Read(buf)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !containsAll(string(buf[:n]), "connected") {
		t.Fatalf("unexpected answer after recovery: %q", string(buf[:n]))
	}
}

// TestSidecarWithoutWatchdogStaysUnreachable documents the raw failure mode:
// without the watchdog the socket path stays gone and the sidecar is dead to
// every client.
func TestSidecarWithoutWatchdogStaysUnreachable(t *testing.T) {
	dir := shortTempDir(t)
	sock := filepath.Join(dir, "s.sock")
	srv := New(Config{
		SocketPath:        sock,
		SessionDB:         filepath.Join(dir, "session.db"),
		WatchdogInterval: 0, // watchdog off
	})
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	if err := os.Remove(sock); err != nil {
		t.Fatalf("remove socket: %v", err)
	}
	time.Sleep(300 * time.Millisecond)
	if c, err := net.Dial("unix", sock); err == nil {
		_ = c.Close()
		t.Fatal("expected the sidecar to stay unreachable without the watchdog")
	}
}

func containsAll(haystack string, needles ...string) bool {
	for _, n := range needles {
		found := false
		for i := 0; i+len(n) <= len(haystack); i++ {
			if haystack[i:i+len(n)] == n {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}
