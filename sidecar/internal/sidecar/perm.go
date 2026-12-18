package sidecar

import "os"

// tightenSessionPerms makes the session database and its SQLite siblings
// private (0600). The database holds the device keys, so a world readable
// file is a credential leak even when the directory is 0700.
func tightenSessionPerms(sessionDB string) {
	paths := []string{
		sessionDB,
		sessionDB + "-wal",
		sessionDB + "-shm",
		sessionDB + "_meta.db",
		sessionDB + "_meta.db-wal",
		sessionDB + "_meta.db-shm",
	}
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			continue // not there yet
		}
		_ = os.Chmod(p, 0o600)
	}
}
