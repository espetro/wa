package sidecar

import (
	"testing"
)

// The Windows path mapping, asserted on any host. The platform and the
// environment are stated explicitly, so these tests say what Windows would
// produce without needing a Windows host. The expected paths are written out
// as strings: the separator belongs to the stated platform, not to the host
// the test happens to run on.

func windowsPaths() Paths {
	return Paths{
		Platform: "windows",
		Env: map[string]string{
			"LOCALAPPDATA": `C:\Users\u\AppData\Local`,
			"USERNAME":     "u",
		},
		Home: `C:\Users\u`,
		Temp: `C:\Users\u\AppData\Local\Temp`,
	}
}

func TestWindowsStateDir(t *testing.T) {
	p := windowsPaths()
	want := `C:\Users\u\AppData\Local\wa`
	if got := p.StateDir(); got != want {
		t.Fatalf("StateDir() = %q, want %q", got, want)
	}
}

func TestWindowsStateDirWithoutLocalAppData(t *testing.T) {
	p := windowsPaths()
	p.Env = map[string]string{}
	want := `C:\Users\u\AppData\Local\wa`
	if got := p.StateDir(); got != want {
		t.Fatalf("StateDir() = %q, want %q", got, want)
	}
}

func TestWindowsSessionDB(t *testing.T) {
	p := windowsPaths()
	want := `C:\Users\u\AppData\Local\wa\session.db`
	if got := p.SessionDB(); got != want {
		t.Fatalf("SessionDB() = %q, want %q", got, want)
	}
}

func TestWindowsRuntimeDirHasNoUid(t *testing.T) {
	p := windowsPaths()
	got := p.RuntimeDir()
	if got == "" {
		t.Fatal("RuntimeDir() is empty")
	}
	// The uid based name would be wa--1 on Windows and wa-0 in the hub.
	for _, bad := range []string{"wa--1", "wa-0"} {
		if got == bad {
			t.Fatalf("RuntimeDir() = %q, it must not be keyed on a uid", got)
		}
	}
	want := `C:\Users\u\AppData\Local\wa\runtime\u`
	if got != want {
		t.Fatalf("RuntimeDir() = %q, want %q", got, want)
	}
}

func TestWindowsUserNameFallsBackToUser(t *testing.T) {
	p := windowsPaths()
	p.Env = map[string]string{"USER": "someone"}
	if got := p.UserName(); got != "someone" {
		t.Fatalf("UserName() = %q, want %q", got, "someone")
	}
	p.Env = map[string]string{}
	if got := p.UserName(); got != "user" {
		t.Fatalf("UserName() = %q, want %q", got, "user")
	}
}

func TestUnixPathsAreUnchanged(t *testing.T) {
	p := Paths{
		Platform: "linux",
		Env: map[string]string{
			"XDG_STATE_HOME":  "/home/u/.local/state",
			"XDG_RUNTIME_DIR": "/run/user/1000",
			"XDG_CONFIG_HOME": "/home/u/.config",
		},
		Home: "/home/u",
		Temp: "/tmp",
	}
	if got, want := p.StateDir(), "/home/u/.local/state/wa"; got != want {
		t.Fatalf("StateDir() = %q, want %q", got, want)
	}
	if got, want := p.RuntimeDir(), "/run/user/1000/wa"; got != want {
		t.Fatalf("RuntimeDir() = %q, want %q", got, want)
	}
	if got, want := p.SocketPath(), "/run/user/1000/wa/sidecar.sock"; got != want {
		t.Fatalf("SocketPath() = %q, want %q", got, want)
	}
	if got, want := p.SessionDB(), "/home/u/.local/state/wa/session.db"; got != want {
		t.Fatalf("SessionDB() = %q, want %q", got, want)
	}
}

func TestSocketPathOverrideWins(t *testing.T) {
	p := windowsPaths()
	p.Env["WA_SIDECAR_SOCKET"] = `C:\custom\sidecar.sock`
	if got, want := p.SocketPath(), `C:\custom\sidecar.sock`; got != want {
		t.Fatalf("SocketPath() = %q, want %q", got, want)
	}
}
