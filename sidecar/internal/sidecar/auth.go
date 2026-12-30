package sidecar

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
)

// pairSession is the pairing an auth.login started, if any. The auth.state
// method reports it while it runs; auth.state and the TUI poll it, so the
// newest QR code is all the session has to keep.
type pairSession struct {
	active bool
	mode   string // "qr" or "code"
	qr     string
	code   string
	err    string
}

// authView is the answer of `auth.state`, `auth.login` and `auth.logout`:
// the link state plus, while pairing, the mode and the freshest code.
func (s *Server) authView() map[string]any {
	s.mu.RLock()
	client := s.client
	pair := s.pair
	s.mu.RUnlock()
	out := map[string]any{}
	if pairedClient(client) {
		out["state"] = "linked"
		if id := client.Store.ID; id != nil {
			out["phone"] = id.User
		}
		return out
	}
	if pair.active {
		out["state"] = "pairing"
		out["mode"] = pair.mode
		if pair.qr != "" {
			out["qr"] = pair.qr
		}
		if pair.code != "" {
			out["code"] = pair.code
		}
		if pair.err != "" {
			out["error"] = pair.err
		}
		return out
	}
	out["state"] = "unlinked"
	return out
}

// pairedClient reports whether the client holds a linked device right now.
func pairedClient(client *whatsmeow.Client) bool {
	return client != nil && client.Store != nil && client.Store.ID != nil && !client.Store.Deleted
}

// pairableClient returns the client a pairing may run on. After a logout the
// device is deleted and cannot pair again, so a fresh one takes its place.
func (s *Server) pairableClient() *whatsmeow.Client {
	s.mu.Lock()
	defer s.mu.Unlock()
	client := s.client
	if client != nil && client.Store != nil && !client.Store.Deleted {
		return client
	}
	if s.container == nil {
		return client
	}
	device := s.container.NewDevice()
	client = whatsmeow.NewClient(device, s.logger())
	client.EnableAutoReconnect = false
	client.EmitAppStateEventsOnFullSync = true
	client.AddEventHandler(s.handleEvent)
	s.device = device
	s.client = client
	return client
}

// authLogin starts a pairing session and returns the view right away: the
// QR codes rotate, so callers poll auth.state for the freshest one. A second
// call while pairing is running is a no-op that returns the same view.
func (s *Server) authLogin(params map[string]any) (map[string]any, error) {
	mode, _ := params["mode"].(string)
	if mode != "code" {
		mode = "qr"
	}
	phone, _ := params["phone"].(string)
	if mode == "code" && phone == "" {
		return nil, errors.New("code pairing needs the phone number; run `wa pair --phone`")
	}
	s.mu.Lock()
	paired := pairedClient(s.client)
	if paired || s.pair.active {
		s.mu.Unlock()
		return s.authView(), nil
	}
	s.pair = pairSession{active: true, mode: mode}
	s.mu.Unlock()
	if s.cfg.Offline {
		s.mu.Lock()
		s.pair = pairSession{}
		s.mu.Unlock()
		return nil, errors.New("offline: pairing is disabled")
	}
	go s.runPair(mode, phone)
	return s.authView(), nil
}

// runPair drives the QR or pairing-code flow on the live client. It mirrors
// the standalone `wa-sidecar pair` flow, but the client stays: on success it
// is the session every other method already uses.
func (s *Server) runPair(mode, phone string) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	defer func() {
		s.mu.Lock()
		s.pair.active = false
		s.mu.Unlock()
	}()
	client := s.pairableClient()
	if client == nil {
		s.setPairErr("no session store")
		return
	}
	qrChan, err := client.GetQRChannel(ctx)
	if err != nil {
		s.setPairErr(err.Error())
		return
	}
	if !client.IsConnected() {
		if err := client.Connect(); err != nil {
			s.setPairErr(err.Error())
			return
		}
	}
	done := make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(done) }) }
	go func() {
		defer finish()
		for item := range qrChan {
			switch item.Event {
			case "code":
				if mode != "code" {
					s.setPairQR(item.Code)
				}
			case "success":
				return
			case "timeout":
				s.setPairErr("pairing timed out; start again")
				return
			case "error":
				s.setPairErr(fmt.Sprint(item.Error))
				return
			}
		}
	}()
	if mode == "code" {
		code, err := client.PairPhone(ctx, phone, true, whatsmeow.PairClientChrome, "Chrome (Mac OS)")
		if err != nil {
			s.setPairErr(err.Error())
		} else {
			s.setPairCode(code)
		}
	}
	select {
	case <-done:
	case <-ctx.Done():
		s.setPairErr("pairing timed out; start again")
	}
}

func (s *Server) setPairQR(code string) {
	s.mu.Lock()
	s.pair.qr = code
	s.pair.err = ""
	s.mu.Unlock()
}

func (s *Server) setPairCode(code string) {
	s.mu.Lock()
	s.pair.code = code
	s.pair.err = ""
	s.mu.Unlock()
}

func (s *Server) setPairErr(message string) {
	s.mu.Lock()
	s.pair.err = message
	s.mu.Unlock()
}

// authLogout unlinks this device. The remove-companion-device IQ needs a
// live connection; when there is none the local store is still deleted, and
// the view says so (`local_only`), because the phone keeps listing the
// device until it is removed there.
func (s *Server) authLogout() (map[string]any, error) {
	s.mu.RLock()
	client := s.client
	paired := pairedClient(client)
	s.mu.RUnlock()
	if !paired {
		return map[string]any{"state": "unlinked"}, nil
	}
	s.mu.Lock()
	s.pair = pairSession{}
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	localOnly := false
	if err := client.Logout(ctx); err != nil {
		client.Disconnect()
		if derr := client.Store.Delete(ctx); derr != nil {
			return nil, fmt.Errorf("logout failed: %v (local delete: %v)", err, derr)
		}
		localOnly = true
	}
	out := map[string]any{"state": "unlinked"}
	if localOnly {
		out["local_only"] = true
	}
	return out, nil
}
