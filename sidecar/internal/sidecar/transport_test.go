package sidecar

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The loopback TCP transport is what the sidecar serves on Windows, where a
// unix socket does not exist. The tests run on every host: the transport is
// chosen by the address file, not by the platform.

func tcpTestServer(t *testing.T, dir string) (*Server, Address) {
	t.Helper()
	addrFile := filepath.Join(dir, "sidecar.addr")
	srv := New(Config{
		AddrFile:  addrFile,
		SessionDB: filepath.Join(dir, "session.db"),
	})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	addr, ok := ReadAddrFile(addrFile)
	if !ok {
		t.Fatal("the sidecar published no readable address file")
	}
	return srv, addr
}

func TestTCPTransportPublishesAnEndpoint(t *testing.T) {
	dir := shortTempDir(t)
	srv, addr := tcpTestServer(t, dir)
	defer srv.Close()

	if addr.Host != "127.0.0.1" {
		t.Fatalf("host = %q, want 127.0.0.1", addr.Host)
	}
	if addr.Port <= 0 {
		t.Fatalf("port = %d, want a bound port", addr.Port)
	}
	if len(addr.Token) < 32 {
		t.Fatalf("token = %q, want a random token", addr.Token)
	}
	if !EndpointAlive(addr, time.Second) {
		t.Fatal("the published endpoint does not accept connections")
	}
}

func TestTCPTransportRequiresTheToken(t *testing.T) {
	dir := shortTempDir(t)
	srv, addr := tcpTestServer(t, dir)
	defer srv.Close()

	// A connection that presents no token is dropped before it may speak.
	c, err := net.Dial("tcp", addr.Host+":"+itoa(addr.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	enc := json.NewEncoder(c)
	if err := enc.Encode(map[string]any{"id": 1, "method": "status"}); err != nil {
		t.Fatal(err)
	}
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	dec := json.NewDecoder(c)
	var resp Response
	if err := dec.Decode(&resp); err == nil {
		t.Fatalf("expected the connection to be dropped, got %+v", resp)
	}
}

func TestTCPTransportServesTheProtocol(t *testing.T) {
	dir := shortTempDir(t)
	srv, addr := tcpTestServer(t, dir)
	defer srv.Close()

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
		t.Fatalf("read: %v", err)
	}
	if strings.TrimSpace(line) != TransportOK {
		t.Fatalf("the handshake was refused: %q", strings.TrimSpace(line))
	}
	enc := json.NewEncoder(c)
	if err := enc.Encode(map[string]any{"id": 1, "method": "status", "auth": addr.Token}); err != nil {
		t.Fatal(err)
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	dec := json.NewDecoder(br)
	var resp Response
	if err := dec.Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Error != "" {
		t.Fatalf("status failed: %s", resp.Error)
	}
	result, ok := resp.Result.(map[string]any)
	if !ok {
		t.Fatalf("result = %#v, want a status object", resp.Result)
	}
	if _, ok := result["connected"]; !ok {
		t.Fatalf("result = %#v, want a connected field", result)
	}
}

func TestTCPTransportRefusesALiveEndpoint(t *testing.T) {
	dir := shortTempDir(t)
	addrFile := filepath.Join(dir, "sidecar.addr")
	srv, addr := tcpTestServer(t, dir)
	defer srv.Close()

	other := New(Config{
		AddrFile:  addrFile,
		SessionDB: filepath.Join(dir, "other.db"),
	})
	if err := other.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	defer other.Close()
	err := other.Start(context.Background())
	if err == nil {
		t.Fatal("expected Start to refuse a live endpoint")
	}
	if !EndpointAlive(addr, time.Second) {
		t.Fatal("the live endpoint died when the second sidecar was refused")
	}
}

func TestTCPTransportRefusesARequestWithoutTheToken(t *testing.T) {
	dir := shortTempDir(t)
	srv, addr := tcpTestServer(t, dir)
	defer srv.Close()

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
		t.Fatalf("read: %v", err)
	}
	if strings.TrimSpace(line) != TransportOK {
		t.Fatalf("the handshake was refused: %q", strings.TrimSpace(line))
	}
	enc := json.NewEncoder(c)
	// The connection presented the right token, but the request does not
	// repeat it.
	if err := enc.Encode(map[string]any{"id": 1, "method": "status"}); err != nil {
		t.Fatal(err)
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	dec := json.NewDecoder(br)
	var resp Response
	if err := dec.Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Error == "" {
		t.Fatal("expected a request without the token to be refused")
	}
}

func TestShutdownRequestStopsTheServer(t *testing.T) {
	dir := shortTempDir(t)
	srv, addr := tcpTestServer(t, dir)
	defer srv.Close()

	c, err := net.Dial("tcp", addr.Host+":"+itoa(addr.Port))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Write([]byte(HandshakeLine(addr.Token) + "\n")); err != nil {
		t.Fatal(err)
	}
	enc := json.NewEncoder(c)
	if err := enc.Encode(map[string]any{"id": 1, "method": "shutdown", "auth": addr.Token}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-srv.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the shutdown request did not stop the server")
	}
}

func TestAddrFileRoundTrip(t *testing.T) {
	want := Address{Host: "127.0.0.1", Port: 4321, Token: "abc123"}
	dir := shortTempDir(t)
	path := filepath.Join(dir, "sidecar.addr")
	if err := WriteAddrFile(path, want); err != nil {
		t.Fatalf("write: %v", err)
	}
	got, ok := ReadAddrFile(path)
	if !ok {
		t.Fatal("the address file did not parse")
	}
	if got != want {
		t.Fatalf("read = %+v, want %+v", got, want)
	}
	RemoveAddrFile(path)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("the address file was not removed")
	}
}

func TestAddrFileRejectsGarbage(t *testing.T) {
	for _, text := range []string{"", "port=0\ntoken=x\n", "port=abc\ntoken=x\n", "port=1234\n"} {
		if _, ok := ParseAddrFile(text); ok {
			t.Fatalf("ParseAddrFile(%q) accepted an unusable file", text)
		}
	}
}

func TestHandshakeValidation(t *testing.T) {
	if !ValidHandshake("token abc\n", "abc") {
		t.Fatal("the handshake line was rejected")
	}
	if ValidHandshake("token abc\n", "abd") {
		t.Fatal("a wrong token was accepted")
	}
	if ValidHandshake("abc\n", "abc") {
		t.Fatal("a line without the prefix was accepted")
	}
}

func TestWindowsAddrFilePath(t *testing.T) {
	p := Paths{
		Platform: "windows",
		Env: map[string]string{
			"LOCALAPPDATA": `C:\Users\u\AppData\Local`,
			"USERNAME":     "u",
		},
		Home: `C:\Users\u`,
		Temp: `C:\Users\u\AppData\Local\Temp`,
	}
	want := `C:\Users\u\AppData\Local\wa\sidecar.addr`
	if got := p.AddrFile(); got != want {
		t.Fatalf("AddrFile() = %q, want %q", got, want)
	}
}

func TestUnixAddrFileIsInTheStateDir(t *testing.T) {
	p := Paths{
		Platform: "linux",
		Env:      map[string]string{"XDG_STATE_HOME": "/home/u/.local/state"},
		Home:     "/home/u",
		Temp:     "/tmp",
	}
	if got, want := p.AddrFile(), "/home/u/.local/state/wa/sidecar.addr"; got != want {
		t.Fatalf("AddrFile() = %q, want %q", got, want)
	}
}

// A connection that presents the wrong token is refused and the refusal is
// logged: the token is the access control of the endpoint, so a refusal means
// that something on the port is not this sidecar.
func TestATokenRefusalIsLogged(t *testing.T) {
	dir := shortTempDir(t)
	addrFile := filepath.Join(dir, "sidecar.addr")
	var log bytes.Buffer
	srv := New(Config{
		AddrFile:  addrFile,
		SessionDB: filepath.Join(dir, "session.db"),
		LogOut:    &log,
	})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	defer srv.Close()
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	addr, ok := ReadAddrFile(addrFile)
	if !ok {
		t.Fatal("the sidecar published no readable address file")
	}

	c, err := net.Dial("tcp", net.JoinHostPort(addr.Host, itoa(addr.Port)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Write([]byte(HandshakeLine("not-the-token") + "\n")); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	br := bufio.NewReader(c)
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if strings.TrimSpace(line) != TransportDenied {
		t.Fatalf("the server answered %q, want %q", strings.TrimSpace(line), TransportDenied)
	}
	if !strings.Contains(log.String(), "refused") {
		t.Fatalf("the refusal was not logged, the log says %q", log.String())
	}
}

// itoa is a tiny helper so the tests do not depend on strconv's import.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [12]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
