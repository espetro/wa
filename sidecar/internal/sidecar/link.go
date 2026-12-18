package sidecar

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"go.mau.fi/whatsmeow/store/sqlstore"
	waLog "go.mau.fi/whatsmeow/util/log"
)

// LinkState is what the session store says about the device.
type LinkState struct {
	// Linked is true when the store holds a device with a JID: the phone
	// accepted this installation.
	Linked bool
	// DeviceID is the JID of the linked device, empty when not linked.
	DeviceID string
}

// LinkedState reports whether the session store holds a linked device.
//
// It opens the store the same way the server does, but never talks to
// WhatsApp: this is the check the pair flow uses to confirm that the pair
// produced a link, instead of trusting the exit code of the pair process.
// The transport does not matter here: the store is on disk.
func LinkedState(ctx context.Context, sessionDB string) (LinkState, error) {
	setPrivateUmask()
	if err := os.MkdirAll(filepath.Dir(sessionDB), 0o700); err != nil {
		return LinkState{}, err
	}
	if err := os.Chmod(filepath.Dir(sessionDB), 0o700); err != nil {
		return LinkState{}, fmt.Errorf("tighten the session directory: %w", err)
	}
	container, err := sqlstore.New(ctx, "sqlite", "file:"+sessionDB+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", waLog.Noop)
	if err != nil {
		return LinkState{}, fmt.Errorf("open session store: %w", err)
	}
	defer container.Close()
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return LinkState{}, fmt.Errorf("load device: %w", err)
	}
	tightenSessionPerms(sessionDB)
	if device == nil || device.ID == nil {
		return LinkState{}, nil
	}
	return LinkState{Linked: true, DeviceID: device.ID.String()}, nil
}
