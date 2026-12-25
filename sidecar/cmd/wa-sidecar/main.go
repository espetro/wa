// wa-sidecar: wa's WhatsApp backend.
//
// It serves the NDJSON protocol described in docs/SIDECAR.md on a published
// loopback TCP endpoint, and pairs a device with a pairing code or a QR code.
//
// Usage:
//
//	wa-sidecar serve [--addr-file path] [--session-db path] [--allow-send] [--debug]
//	wa-sidecar pair --phone +15550000001 [--session-db path] [--qr]
//	wa-sidecar linked [--session-db path]
//	wa-sidecar version
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/espetro/wa/sidecar/internal/sidecar"
)

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	switch os.Args[1] {
	case "serve":
		os.Exit(serve(os.Args[2:]))
	case "pair":
		os.Exit(pair(os.Args[2:]))
	case "linked":
		os.Exit(linked(os.Args[2:]))
	case "version", "--version", "-v":
		fmt.Println(sidecar.Version)
		os.Exit(0)
	case "help", "--help", "-h":
		usage()
		os.Exit(0)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n", os.Args[1])
		usage()
		os.Exit(2)
	}
}

func usage() {
	fmt.Fprint(os.Stderr, `wa-sidecar: wa's WhatsApp backend (whatsmeow)

  wa-sidecar serve   [--addr-file path] [--session-db path] [--allow-send] [--debug] [--offline]
  wa-sidecar pair    --phone +15550000001 [--session-db path] [--qr]
  wa-sidecar linked  [--session-db path]
  wa-sidecar version
`)
}

// linked reports whether the session store holds a linked device. It never
// talks to WhatsApp: it only reads the store, so it is safe to run right
// after a pairing.
func linked(args []string) int {
	fs := flag.NewFlagSet("linked", flag.ExitOnError)
	sessionDB := fs.String("session-db", sidecar.DefaultSessionDB(), "whatsmeow session.db path")
	_ = fs.Parse(args)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	state, err := sidecar.LinkedState(ctx, *sessionDB)
	if err != nil {
		fmt.Fprintf(os.Stderr, "wa-sidecar linked: %v\n", err)
		return 1
	}
	if !state.Linked {
		fmt.Println("not linked")
		return 1
	}
	fmt.Printf("linked %s\n", state.DeviceID)
	return 0
}

func serve(args []string) int {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	addrFile := fs.String("addr-file", sidecar.DefaultAddrFile(), "loopback endpoint file (the published port and token)")
	sessionDB := fs.String("session-db", sidecar.DefaultSessionDB(), "whatsmeow session.db path")
	allowSend := fs.Bool("allow-send", envBool("WA_SIDECAR_ALLOW_SEND"), "allow send/reply")
	debug := fs.Bool("debug", envBool("WA_SIDECAR_DEBUG"), "verbose logging to stderr")
	offline := fs.Bool("offline", envBool("WA_SIDECAR_OFFLINE"), "serve the metadata store without connecting to WhatsApp")
	_ = fs.Parse(args)

	srv := sidecar.New(sidecar.Config{
		AddrFile:  *addrFile,
		SessionDB: *sessionDB,
		AllowSend: *allowSend,
		Debug:     *debug,
		Offline:   *offline,
		LogOut:    os.Stderr,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := srv.Open(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "sidecar: %v\n", err)
		return 1
	}
	if err := srv.Start(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "sidecar: %v\n", err)
		srv.Close()
		return 1
	}
	fmt.Fprintf(os.Stderr, "wa-sidecar listening on the loopback endpoint %s\n", *addrFile)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	select {
	case <-sig:
	case <-srv.Done():
		// The hub asked the sidecar to stop over the protocol: a signal is
		// not deliverable on every platform.
	}
	srv.Close()
	return 0
}

func pair(args []string) int {
	fs := flag.NewFlagSet("pair", flag.ExitOnError)
	phone := fs.String("phone", "", "phone number in E.164 format, for a pairing code")
	qr := fs.Bool("qr", false, "use a QR code instead of a pairing code")
	sessionDB := fs.String("session-db", sidecar.DefaultSessionDB(), "whatsmeow session.db path")
	timeout := fs.Duration("timeout", 3*time.Minute, "how long to wait for the link")
	_ = fs.Parse(args)

	if *phone == "" && !*qr {
		fmt.Fprintln(os.Stderr, "wa-sidecar pair: --phone +15550000001 (or --qr) is required")
		return 2
	}

	srv := sidecar.New(sidecar.Config{SessionDB: *sessionDB, LogOut: os.Stderr})
	ctx, cancel := context.WithTimeout(context.Background(), *timeout)
	defer cancel()
	err := srv.Pair(ctx, sidecar.PairOptions{Phone: *phone, QR: *qr}, func(ev sidecar.PairEvent) {
		switch ev.Stage {
		case "code":
			fmt.Printf("pairing code: %s\n", ev.Code)
		case "qr":
			fmt.Printf("qr: %s\n", ev.Data)
		case "done":
			fmt.Println("paired")
		}
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "wa-sidecar pair: %v\n", err)
		return 1
	}
	return 0
}

func envBool(name string) bool {
	v := os.Getenv(name)
	switch v {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

var _ = json.Marshal
