package sidecar

import (
	"fmt"
	"os"
	"path"
	"runtime"
	"strings"
)

// Paths holds wa's platform-specific paths.
//
// The platform and the environment are explicit inputs, so the Windows
// mapping is the same on every host: a test states the platform and the
// environment it wants and gets the paths that platform would produce.
type Paths struct {
	// Platform is the GOOS the paths are computed for ("windows", "darwin", ...).
	Platform string
	// Env is the environment to read.
	Env map[string]string
	// Home is the user's home directory.
	Home string
	// Temp is the system temporary directory.
	Temp string
}

// DefaultPaths returns the paths of the running host.
func DefaultPaths() Paths {
	home, _ := os.UserHomeDir()
	env := make(map[string]string)
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 {
			env[kv[:i]] = kv[i+1:]
		}
	}
	return Paths{Platform: runtime.GOOS, Env: env, Home: home, Temp: os.TempDir()}
}

func (p Paths) get(key string) string {
	if p.Env == nil {
		return ""
	}
	return p.Env[key]
}

func (p Paths) isWindows() bool {
	return p.Platform == "windows"
}

// joinPath joins path segments the way the stated platform does.
//
// filepath.Join follows the host's separator, so a test that states a
// platform would get the host's separator instead of the stated one. The
// Windows mapping has to be the same string on every host, the way the hub's
// path layer joins with the Windows separator.
func joinPath(platform string, parts ...string) string {
	if platform != "windows" {
		return path.Join(parts...)
	}
	cleaned := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			continue
		}
		cleaned = append(cleaned, strings.TrimRight(part, `\/`))
	}
	if len(cleaned) == 0 {
		return ""
	}
	return strings.Join(cleaned, `\`)
}

// UserName is the per-user name Windows uses for its per-user directories.
func (p Paths) UserName() string {
	for _, key := range []string{"USERNAME", "USER"} {
		if v := strings.TrimSpace(p.get(key)); v != "" {
			return v
		}
	}
	return "user"
}

// StateDir returns wa's state directory: %LOCALAPPDATA%\wa on Windows, else
// $XDG_STATE_HOME/wa, else ~/.local/state/wa.
func (p Paths) StateDir() string {
	if p.isWindows() {
		if base := p.get("LOCALAPPDATA"); base != "" {
			return joinPath(p.Platform, base, "wa")
		}
		return joinPath(p.Platform, p.Home, "AppData", "Local", "wa")
	}
	if base := p.get("XDG_STATE_HOME"); base != "" {
		return joinPath(p.Platform, base, "wa")
	}
	return joinPath(p.Platform, p.Home, ".local", "state", "wa")
}

// RuntimeDir returns the per-user runtime directory that holds the socket.
//
// On Windows there is no uid: os.Getuid returns -1 there, so every account
// would share one directory. The user name is what tells them apart.
func (p Paths) RuntimeDir() string {
	if p.isWindows() {
		return joinPath(p.Platform, p.StateDir(), "runtime", p.UserName())
	}
	if dir := p.get("XDG_RUNTIME_DIR"); dir != "" {
		return joinPath(p.Platform, dir, "wa")
	}
	return joinPath(p.Platform, p.Temp, fmt.Sprintf("wa-%d", os.Getuid()))
}

// SocketPath returns the sidecar socket path. WA_SIDECAR_SOCKET wins; else
// the runtime dir's sidecar.sock.
func (p Paths) SocketPath() string {
	if s := p.get("WA_SIDECAR_SOCKET"); s != "" {
		return s
	}
	return joinPath(p.Platform, p.RuntimeDir(), "sidecar.sock")
}

// AddrFile returns the sidecar's published loopback endpoint file.
//
// WA_SIDECAR_ADDR wins. On Windows the file is <state dir>/sidecar.addr,
// because a Windows socket has no 0600 mode and the token in the file is
// the access control. On the platforms that serve a unix socket the file is
// empty: the socket's mode is the access control there.
func (p Paths) AddrFile() string {
	if s := p.get("WA_SIDECAR_ADDR"); s != "" {
		return s
	}
	if !p.isWindows() {
		return ""
	}
	return joinPath(p.Platform, p.StateDir(), "sidecar.addr")
}

// SessionDB returns the wa-owned whatsmeow session.db path.
func (p Paths) SessionDB() string {
	if s := p.get("WA_SESSION_DB"); s != "" {
		return s
	}
	if p.Platform == "darwin" {
		return joinPath(p.Platform, p.Home, "Library", "Application Support", "wa", "session.db")
	}
	return joinPath(p.Platform, p.StateDir(), "session.db")
}
