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
// Windows has no unix socket for the sidecar to serve on: the compiled
// runtime wraps every AF_UNIX path out there, and a named pipe is not
// something the Go side can dial. The sidecar binds 127.0.0.1 on an
// ephemeral port instead, publishes the port and a per-session token in an
// address file, and every connection presents the token before it may speak
// the NDJSON protocol.
//
// On macOS and Linux nothing of this applies: the unix socket keeps its 0600
// mode as the access control, and no token is required or published.

// Address is a published loopback endpoint.
type Address struct {
	Host  string
	Port  int
	Token string
}

// AddrFileMode is the mode of the address file on the platforms that have
// POSIX modes. The file holds the token, so nobody else may read it.
const AddrFileMode = 0o600

// handshakePrefix opens the transport handshake.
const handshakePrefix = "token "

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

// WriteAddrFile publishes an endpoint, atomically enough for a reader that
// polls it.
func WriteAddrFile(path string, a Address) error {
	if dir := filepath.Dir(path); dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	body := fmt.Sprintf("host=%s\nport=%d\ntoken=%s\n", a.Host, a.Port, a.Token)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(body), AddrFileMode); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		// Windows has no POSIX modes: the per-user state directory ACL is
		// the access control there.
		_ = os.Chmod(tmp, AddrFileMode)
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
