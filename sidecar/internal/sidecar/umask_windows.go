//go:build windows

package sidecar

// setPrivateUmask is a no-op on Windows: the platform has no umask, and the
// session directory inherits the ACL of the user's profile.
func setPrivateUmask() {}
