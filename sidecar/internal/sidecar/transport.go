package sidecar

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// The loopback TCP transport.
//
// The sidecar binds 127.0.0.1 on an ephemeral port, publishes the port and a
// per-session token in an endpoint file, and every connection presents the
// token before it may speak the NDJSON protocol.
//
// One transport on every platform: a unix socket file can be deleted under a
// live listener, and then every connect fails while the process still looks
// healthy. A published port has no such failure mode.

// Address is a published loopback endpoint.
type Address struct {
	Host  string
	Port  int
	Token string
}

// AddrFileMode is the mode of the endpoint file on the platforms that have
// POSIX modes. The file holds the token, so nobody else may read it.
const AddrFileMode = 0o600

// handshakePrefix opens the transport handshake.
const handshakePrefix = "token "

// TransportOK is the answer a server sends when the token was accepted.
const TransportOK = "ok"

// TransportDenied is the answer a server sends when the token was refused.
const TransportDenied = "denied"

// NewToken returns a random transport token.
func NewToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// ParseAddrFile parses a published endpoint.
func ParseAddrFile(text string) (Address, bool) {
	var a Address
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		idx := strings.Index(line, "=")
		if idx < 0 {
			continue
		}
		key, value := line[:idx], line[idx+1:]
		switch key {
		case "host":
			a.Host = value
		case "port":
			n, err := strconv.Atoi(value)
			if err != nil {
				return Address{}, false
			}
			a.Port = n
		case "token":
			a.Token = value
		}
	}
	if a.Host == "" {
		a.Host = "127.0.0.1"
	}
	if a.Port <= 0 || a.Port > 65535 || a.Token == "" {
		return Address{}, false
	}
	return a, true
}

// ReadAddrFile reads a published endpoint.
func ReadAddrFile(path string) (Address, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Address{}, false
	}
	return ParseAddrFile(string(raw))
}

// WriteAddrFile publishes an endpoint, atomically enough for a reader that polls it.
func WriteAddrFile(path string, a Address) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	body := fmt.Sprintf("host=%s\nport=%d\ntoken=%s\n", a.Host, a.Port, a.Token)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(body), AddrFileMode); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		// The directory holds the token: only the user may read it.
		_ = os.Chmod(dir, 0o700)
	}
	return os.Rename(tmp, path)
}

// RemoveAddrFile removes a published endpoint.
func RemoveAddrFile(path string) {
	_ = os.Remove(path)
}

// EndpointAlive reports whether something accepts connections on the
// endpoint. It is how a second sidecar learns that the endpoint it found is
// already in use.
func EndpointAlive(a Address, timeout time.Duration) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort(a.Host, strconv.Itoa(a.Port)), timeout)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// HandshakeLine is the line a client sends before its first request.
func HandshakeLine(token string) string {
	return handshakePrefix + token
}

// ValidHandshake reports whether the line is the handshake for the token.
func ValidHandshake(line, token string) bool {
	return strings.TrimRight(line, "\r\n") == HandshakeLine(token)
}
