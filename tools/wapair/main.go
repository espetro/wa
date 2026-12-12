// wapair: pair whatsapp-tui's whatsmeow session store via an 8-char pairing
// code instead of QR. Shares session.db with whatsapp-tui so the resulting
// device creds are picked up on next launch.
//
// Usage: go run . +346XXXXXXXXX
package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "github.com/mattn/go-sqlite3"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func sessionDB() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "Application Support", "whatsapp-tui", "session.db")
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: wapair <phone e.g. +346XXXXXXXXX>")
		os.Exit(2)
	}
	phone := os.Args[1]
	ctx := context.Background()

	container, err := sqlstore.New(ctx, "sqlite3", "file:"+sessionDB()+"?_foreign_keys=on", nil)
	if err != nil {
		fmt.Fprintln(os.Stderr, "store:", err)
		os.Exit(1)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, "device:", err)
		os.Exit(1)
	}

	// Present as a regular Chrome-on-macOS web client, like real WhatsApp Web.
	store.DeviceProps.Os = proto.String("Mac OS")
	store.DeviceProps.PlatformType = waCompanionReg.DeviceProps_CHROME.Enum()
	store.SetOSInfo("Mac OS", [3]uint32{14, 5, 0})

	client := whatsmeow.NewClient(device, nil)

	done := make(chan error, 1)
	client.AddEventHandler(func(evt any) {
		switch v := evt.(type) {
		case *events.PairSuccess:
			fmt.Println("paired as", v.ID)
			done <- nil
		case *events.Connected:
			fmt.Fprintln(os.Stderr, "connected, requesting pairing code…")
		}
	})

	qrChan, err := client.GetQRChannel(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, "qr channel:", err)
		os.Exit(1)
	}
	go func() {
		for evt := range qrChan {
			if evt.Event == "code" {
				fmt.Fprintln(os.Stderr, "(qr code issued; ignoring, using pair code)")
			} else if evt.Event == "error" {
				fmt.Fprintln(os.Stderr, "qr error:", evt.Error)
			}
		}
	}()

	if err := client.Connect(); err != nil {
		fmt.Fprintln(os.Stderr, "connect:", err)
		os.Exit(1)
	}

	// wait for the socket to be fully up, then request the code
	time.Sleep(2 * time.Second)
	code, err := client.PairPhone(ctx, phone, true, whatsmeow.PairClientChrome, "Chrome (Mac OS)")
	if err != nil {
		fmt.Fprintln(os.Stderr, "pairphone:", err)
		os.Exit(1)
	}
	fmt.Printf("pairing code: %s\n", code)
	fmt.Fprintln(os.Stderr, "on your phone: WhatsApp → Linked devices → Link a device → Link with phone number instead")
	fmt.Fprintln(os.Stderr, "enter the code, then wait…")

	select {
	case err := <-done:
		if err != nil {
			fmt.Fprintln(os.Stderr, "pair failed:", err)
			os.Exit(1)
		}
		fmt.Println("success — restart whatsapp-tui to pick up the session")
	case <-time.After(3 * time.Minute):
		fmt.Fprintln(os.Stderr, "timed out waiting for pairing")
		os.Exit(1)
	}
	client.Disconnect()
}
