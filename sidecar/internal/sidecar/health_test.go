package sidecar

import (
	"bufio"
	"encoding/json"
	"net"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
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
	// connected event clears the reconnecting flag and the permanent
	// failure, as the event handler does.
	srv.reconnecting = false
	srv.healthPermanent = false
	if got := srv.healthStateOf(true, true); got != healthReady {
		t.Fatalf("a recovered link is %v, want %v", got, healthReady)
	}
}

// The states the sidecar names are the states the hub knows: the hub drops
// an answer with a state it does not know and falls back to `status`.
func TestHealthStatesAreTheOnesTheHubKnows(t *testing.T) {
	// The vocabulary of hub/src/health.ts.
	known := map[string]bool{
		"logged_out":   true,
		"connecting":   true,
		"reconnecting": true,
		"syncing":      true,
		"ready":        true,
		"error":        true,
		"sidecar_down": true,
		"disconnected": true,
	}
	for _, state := range []string{
		healthLoggedOut,
		healthConnecting,
		healthReconnecting,
		healthSyncing,
		healthReady,
		healthStateError,
		healthDisconnected,
	} {
		if !known[state] {
			t.Fatalf("the state %q is not one the hub knows", state)
		}
	}
	// `sidecar_down` is the hub's own state: the sidecar cannot say it,
	// because it cannot say anything when it does not answer at all.
	if known["sidecar_down"] && healthStateError == "sidecar_down" {
		t.Fatal("the sidecar must not claim the sidecar_down state")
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
		t.Fatalf("the endpoint file is not readable: %s", addrFile)
	}
	c, err := net.Dial("tcp", net.JoinHostPort(addr.Host, strconv.Itoa(addr.Port)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	// The transport token comes first, before any request.
	if _, err := c.Write([]byte(HandshakeLine(addr.Token) + "\n")); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	answer, err := br.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(answer) != TransportOK {
		t.Fatalf("the handshake answered %q, want %q", strings.TrimSpace(answer), TransportOK)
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
	warnings, ok := h["warnings"].([]string)
	if !ok {
		t.Fatalf("warnings is not a list: %#v", h["warnings"])
	}
	found := false
	for _, w := range warnings {
		if w == "keepalive_timeout" {
			found = true
		}
	}
	if !found {
		t.Fatalf("the keepalive warning is missing: %#v", warnings)
	}
	if _, ok := h["keepalive"]; !ok {
		t.Fatalf("the keepalive facts are missing: %#v", h)
	}
}
