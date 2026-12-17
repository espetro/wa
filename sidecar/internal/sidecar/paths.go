package sidecar

import (
	"fmt"
	"os"
	"path/filepath"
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
			return filepath.Join(base, "wa")
		}
		return filepath.Join(p.Home, "AppData", "Local", "wa")
	}
	if base := p.get("XDG_STATE_HOME"); base != "" {
		return filepath.Join(base, "wa")
	}
	return filepath.Join(p.Home, ".local", "state", "wa")
}

// RuntimeDir returns the per-user runtime directory that holds the socket.
//
// On Windows there is no uid: os.Getuid returns -1 there, so every account
// would share one directory. The user name is what tells them apart.
func (p Paths) RuntimeDir() string {
	if p.isWindows() {
		return filepath.Join(p.StateDir(), "runtime", p.UserName())
	}
	if dir := p.get("XDG_RUNTIME_DIR"); dir != "" {
		return filepath.Join(dir, "wa")
	}
	return filepath.Join(p.Temp, fmt.Sprintf("wa-%d", os.Getuid()))
}

// SocketPath returns the sidecar socket path. WA_SIDECAR_SOCKET wins; else
// the runtime dir's sidecar.sock.
func (p Paths) SocketPath() string {
	if s := p.get("WA_SIDECAR_SOCKET"); s != "" {
		return s
	}
	return filepath.Join(p.RuntimeDir(), "sidecar.sock")
}

// SessionDB returns the wa-owned whatsmeow session.db path.
func (p Paths) SessionDB() string {
	if s := p.get("WA_SESSION_DB"); s != "" {
		return s
	}
	if p.Platform == "darwin" {
		return filepath.Join(p.Home, "Library", "Application Support", "wa", "session.db")
	}
	return filepath.Join(p.StateDir(), "session.db")
}
