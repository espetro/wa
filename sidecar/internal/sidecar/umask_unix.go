//go:build !windows

package sidecar

import "syscall"

// setPrivateUmask makes every file this process creates private to the user
// (0600 for files, 0700 for directories). SQLite creates the -wal and -shm
// siblings of the session database itself, so the umask is the only way to
// keep those private as well.
func setPrivateUmask() {
	syscall.Umask(0o077)
}
