package sidecar

import (
	"bufio"
	"encoding/json"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types/events"
)

// The health method has to answer without the network: a health call that
// waits for WhatsApp is useless exactly when the user needs it.
func TestHealthAnswersWithoutTheNetwork(t *testing.T) {
	srv := New(Config{SessionDB: filepath.Join(t.TempDir(), "session.db")})
	res := srv.health()
	h, ok := res["health"].(map[string]any)
	if !ok {
		t.Fatalf("health is not an object: %#v", res["health"])
	}
	// No device is linked: the fact is "logged_out", not "disconnected".
	if h["state"] != healthLoggedOut {
		t.Fatalf("state = %v, want %v", h["state"], healthLoggedOut)
	}
	if h["connected"] != false {
		t.Fatalf("connected = %v, want false", h["connected"])
	}
	if h["logged_in"] != false {
		t.Fatalf("logged_in = %v, want false", h["logged_in"])
	}
	if _, ok := res["send_allowed"]; !ok {
		t.Fatalf("send_allowed is missing: %#v", res)
	}
	// The answer is complete: the hub parses every one of these keys.
	for _, key := range []string{"state", "connected", "logged_in", "since", "now", "reconnect", "sync", "warnings"} {
		if _, ok := h[key]; !ok {
			t.Fatalf("health has no %q: %#v", key, h)
		}
	}
}

// Every state the sidecar can be in is told apart, because each one has its
// own repair.
func TestHealthTellsTheStatesApart(t *testing.T) {
	srv := New(Config{SessionDB: filepath.Join(t.TempDir(), "session.db")})

	if got := srv.healthStateOf(false, false); got != healthLoggedOut {
		t.Fatalf("an unpaired device is %v, want %v", got, healthLoggedOut)
	}

	srv.healthEverConnected = true
	if got := srv.healthStateOf(false, true); got != healthDisconnected {
		t.Fatalf("a dropped link is %v, want %v", got, healthDisconnected)
	}

	srv.reconnecting = true
	if got := srv.healthStateOf(false, true); got != healthReconnecting {
		t.Fatalf("a retrying link is %v, want %v", got, healthReconnecting)
	}

	srv.reconnecting = false
	if got := srv.healthStateOf(true, true); got != healthReady {
		t.Fatalf("a live link is %v, want %v", got, healthReady)
	}

	srv.healthOfflinePending = 7
	if got := srv.healthStateOf(true, true); got != healthSyncing {
		t.Fatalf("a catching-up link is %v, want %v", got, healthSyncing)
	}

	srv.healthOfflinePending = 0
	srv.healthHistoryChunks = 2
	srv.healthHistoryProgress = 40
	if got := srv.healthStateOf(true, true); got != healthSyncing {
		t.Fatalf("a syncing history is %v, want %v", got, healthSyncing)
	}

	srv.healthHistoryProgress = 100
	if got := srv.healthStateOf(true, true); got != healthReady {
		t.Fatalf("a finished history is %v, want %v", got, healthReady)
	}
}

// A permanent failure is not a link that is retrying: it says "error", so
// the person is told to fix the cause instead of waiting.
func TestHealthSaysErrorOnAPermanentFailure(t *testing.T) {
	srv := New(Config{SessionDB: filepath.Join(t.TempDir(), "session.db")})
	srv.healthEverConnected = true
	srv.reconnecting = true
	srv.healthSetError("temporary_ban", "WhatsApp temporarily banned this account", true)

	if got := srv.healthStateOf(false, true); got != healthStateError {
		t.Fatalf("a permanent failure is %v, want %v", got, healthStateError)
	}
	// A link that came back up is a link that works, so it says so. The
	// connected event handler clears the reconnecting flag and the
	// permanent failure, so the test drives that handler: setting the
	// flag by hand would pass even when the handler no longer clears it.
	srv.handleEvent(&events.Connected{})
	if got := srv.healthStateOf(true, true); got != healthReady {
		t.Fatalf("a recovered link is %v, want %v", got, healthReady)
	}
	// And the permanent failure is over: a link that drops again for an
	// ordinary reason is a link that is retrying, not a link that cannot
	// work. Without the clearing the state would still say "error".
	srv.handleEvent(&events.Disconnected{})
	if got := srv.healthStateOf(false, true); got != healthReconnecting {
		t.Fatalf("a link that dropped again is %v, want %v", got, healthReconnecting)
	}
}

// The history progress is unknown until it is known, and "unknown" is not
// "0%". A sidecar that reports zero before the first chunk arrives makes the
// client show a progress that nobody measured.
func TestHealthHistoryProgressIsUnknownUntilItIsKnown(t *testing.T) {
	srv := New(Config{SessionDB: filepath.Join(t.TempDir(), "session.db")})

	// A chunk arrives without a progress value, which is what the wire
	// looks like for a chunk that carries none.
	srv.handleEvent(&events.HistorySync{Data: &waHistorySync.HistorySync{}})

	sync, ok := srv.healthSnapshot()["sync"].(map[string]any)
	if !ok {
		t.Fatalf("the sync facts are not an object: %#v", srv.healthSnapshot()["sync"])
	}
	if _, ok := sync["history_progress"]; ok {
		t.Fatalf("the history progress is reported as %v, want it unknown", sync["history_progress"])
	}
	if got := sync["history_chunks"]; got != 1 {
		t.Fatalf("the history chunks are %v, want 1", got)
	}
}

// The method is on the wire, under the name the hub asks for.
func TestHealthMethodOverTheWire(t *testing.T) {
	dir := t.TempDir()
	addrFile := filepath.Join(dir, "sidecar.addr")
	srv := New(Config{AddrFile: addrFile, SessionDB: filepath.Join(dir, "session.db")})
	if err := srv.Open(t.Context()); err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := srv.Start(t.Context()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	addr, ok := ReadAddrFile(addrFile)
	if !ok {
		t.Fatal("the sidecar published no readable address file")
	}
	c, err := net.Dial("tcp", addr.Host+":"+itoa(addr.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Write([]byte(HandshakeLine(addr.Token) + "\n")); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(line) != TransportOK {
		t.Fatalf("the handshake was refused: %q", strings.TrimSpace(line))
	}
	enc := json.NewEncoder(c)
	dec := json.NewDecoder(br)
	if err := enc.Encode(Request{ID: 7, Method: "health", Auth: addr.Token}); err != nil {
		t.Fatal(err)
	}
	var resp Response
	if err := dec.Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if resp.Error != "" {
		t.Fatalf("health answered with an error: %s", resp.Error)
	}
	result, ok := resp.Result.(map[string]any)
	if !ok {
		t.Fatalf("the result is not an object: %#v", resp.Result)
	}
	if _, ok := result["health"]; !ok {
		t.Fatalf("the result has no health: %#v", result)
	}
	if _, ok := result["send_allowed"]; !ok {
		t.Fatalf("the result has no send_allowed: %#v", result)
	}
}

// The keepalive warning is the one the hub shows as "the link may drop".
func TestHealthReportsTheKeepaliveFailures(t *testing.T) {
	srv := New(Config{SessionDB: filepath.Join(t.TempDir(), "session.db"), Now: func() time.Time {
		return time.Unix(1700000000, 0)
	}})
	srv.healthKeepAliveErrors = 2
	srv.healthKeepAliveLastOK = time.Unix(1700000000, 0)
	h := srv.healthSnapshot()

	ka := h["keepalive"].(map[string]any)
	if ka["errors"] != 2 {
		t.Fatalf("keepalive.errors = %v, want 2", ka["errors"])
	}
	if ka["last_success"] != int64(1700000000) {
		t.Fatalf("keepalive.last_success = %v, want 1700000000", ka["last_success"])
	}
}

