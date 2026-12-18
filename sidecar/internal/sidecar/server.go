// Package sidecar implements wa's whatsmeow backend: a Unix-socket NDJSON
// server (docs/SIDECAR.md) plus an 8-character pairing-code / QR flow.
//
// Session and message metadata live in wa-owned paths under XDG_STATE_HOME/wa
// (or ~/Library/Application Support/wa on macOS). It never reads or writes
// whatsapp-tui's paths unless the user explicitly migrates with `wa migrate`.
package sidecar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	waCompanionReg "go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/proto/waWeb"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

// Version is stamped at build time via -ldflags.
var Version = "0.1.0-dev"

// SocketPath returns the sidecar socket path. WA_SIDECAR_SOCKET wins; else
// $XDG_RUNTIME_DIR/wa/sidecar.sock, else $TMPDIR/wa-<uid>/sidecar.sock.
func SocketPath() string {
	if p := os.Getenv("WA_SIDECAR_SOCKET"); p != "" {
		return p
	}
	dir := os.Getenv("XDG_RUNTIME_DIR")
	if dir == "" {
		dir = filepath.Join(os.TempDir(), fmt.Sprintf("wa-%d", os.Getuid()))
	}
	return filepath.Join(dir, "wa", "sidecar.sock")
}

// StateDir returns wa's state directory (never whatsapp-tui's).
func StateDir() string {
	if p := os.Getenv("XDG_STATE_HOME"); p != "" {
		return filepath.Join(p, "wa")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "state", "wa")
}

// DefaultSessionDB returns the wa-owned whatsmeow session.db path.
func DefaultSessionDB() string {
	if p := os.Getenv("WA_SESSION_DB"); p != "" {
		return p
	}
	if runtime.GOOS == "darwin" {
		home, _ := os.UserHomeDir()
		return filepath.Join(home, "Library", "Application Support", "wa", "session.db")
	}
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(base, "wa", "session.db")
}

// Config configures a Server.
type Config struct {
	SocketPath  string
	SessionDB   string
	AllowSend   bool
	SendsPerMin int
	Debug       bool
	LogOut      io.Writer
	Now         func() time.Time
	// WatchdogInterval is how often the server checks that its socket file
	// still exists. The macOS per-user temp directory is purged on logout,
	// which unlinks the socket under a live listener: the sidecar then owns a
	// listener nobody can reach. The watchdog re-creates the listener at the
	// same path. Zero disables the watchdog.
	WatchdogInterval time.Duration
}

// Server is the NDJSON sidecar.
type Server struct {
	cfg Config
	log waLog.Logger

	mu           sync.RWMutex
	container    *sqlstore.Container
	device       *store.Device
	client       *whatsmeow.Client
	meta         *sql.DB
	ln           net.Listener
	closed       bool
	loggedOut    bool
	reconnecting bool
	stopping     bool
	sessionDB    string
	stopWatchdog chan struct{}

	obsMu sync.Mutex
	obs   map[int]func(Event)
	obsID int

	// The health facts: what the sidecar knows about the link, learned from
	// the event handler. The health method reads them and never asks the
	// network, so it answers while the link is down.
	healthStateName          string
	healthSince              time.Time
	healthEverConnected      bool
	healthReconnectAttempts  int
	healthReconnectNextAt    time.Time
	healthReconnectBackoffMs int64
	healthLastConnected      time.Time
	healthLastDisconnect     time.Time
	healthLastError          *healthError
	healthOfflinePending     int
	healthOfflineDone        bool
	healthHistoryChunks      int
	healthHistoryProgress    int
	healthHistoryLastAt      time.Time
	healthKeepAliveErrors    int
	healthKeepAliveLastOK    time.Time

	sendMu    sync.Mutex
	sendTimes []time.Time
}

// New creates a Server (does not open the session or listen yet).
func New(cfg Config) *Server {
	if cfg.SocketPath == "" {
		cfg.SocketPath = SocketPath()
	}
	if cfg.SessionDB == "" {
		cfg.SessionDB = DefaultSessionDB()
	}
	if cfg.SendsPerMin <= 0 {
		cfg.SendsPerMin = 20
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.LogOut == nil {
		cfg.LogOut = io.Discard
	}
	// The history progress is unknown until the first chunk arrives.
	return &Server{cfg: cfg, obs: make(map[int]func(Event)), healthHistoryProgress: -1}
}

func (s *Server) logger() waLog.Logger {
	if !s.cfg.Debug {
		return waLog.Noop
	}
	return waLog.Zerolog(zerolog.New(zerolog.ConsoleWriter{Out: s.cfg.LogOut, NoColor: true, TimeFormat: "15:04:05.000"}).
		With().Timestamp().Logger().Level(zerolog.DebugLevel))
}

// Open initializes the session store, metadata DB, and WhatsApp client.
func (s *Server) Open(ctx context.Context) error {
	// The session store holds the device keys: everything it creates has to
	// be private to this user.
	setPrivateUmask()
	if err := os.MkdirAll(filepath.Dir(s.cfg.SessionDB), 0o700); err != nil {
		return err
	}
	if err := os.Chmod(filepath.Dir(s.cfg.SessionDB), 0o700); err != nil {
		return fmt.Errorf("tighten the session directory: %w", err)
	}
	container, err := sqlstore.New(ctx, "sqlite", "file:"+s.cfg.SessionDB+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", s.logger())
	if err != nil {
		return fmt.Errorf("open session store: %w", err)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		_ = container.Close()
		return fmt.Errorf("load device: %w", err)
	}
	meta, err := sql.Open("sqlite", s.cfg.SessionDB+"_meta.db?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)")
	if err != nil {
		_ = container.Close()
		return fmt.Errorf("open metadata db: %w", err)
	}
	if err := initMetaSchema(meta); err != nil {
		_ = meta.Close()
		_ = container.Close()
		return err
	}
	tightenSessionPerms(s.cfg.SessionDB)

	store.DeviceProps.Os = proto.String("Mac OS")
	store.DeviceProps.PlatformType = waCompanionReg.DeviceProps_CHROME.Enum()
	store.SetOSInfo("Mac OS", [3]uint32{14, 5, 0})

	client := whatsmeow.NewClient(device, s.logger())
	client.EnableAutoReconnect = false
	client.EmitAppStateEventsOnFullSync = true
	client.AddEventHandler(s.handleEvent)

	s.mu.Lock()
	s.container = container
	s.device = device
	s.client = client
	s.meta = meta
	s.sessionDB = s.cfg.SessionDB
	s.mu.Unlock()
	return nil
}

// Start connects to WhatsApp (if paired) and starts listening on the socket.
func (s *Server) Start(ctx context.Context) error {
	ln, err := s.listen()
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.ln = ln
	s.mu.Unlock()
	go s.accept(ln)

	interval := s.cfg.WatchdogInterval
	if interval == 0 {
		interval = DefaultWatchdogInterval
	}
	if interval > 0 {
		s.mu.Lock()
		if s.stopWatchdog == nil {
			s.stopWatchdog = make(chan struct{})
		}
		stop := s.stopWatchdog
		s.mu.Unlock()
		go s.watchdog(interval, stop)
	}

	s.mu.RLock()
	client := s.client
	paired := client != nil && client.Store.ID != nil
	s.mu.RUnlock()
	if paired {
		go s.connectWithRetry(ctx)
	}
	return nil
}

// DefaultWatchdogInterval is how often the server checks that its socket file
// still exists.
const DefaultWatchdogInterval = time.Second

// listen creates the unix listener at the socket path.
//
// Only a stale socket file is removed: if another live sidecar owns the path,
// the listener refuses to hijack it.
func (s *Server) listen() (net.Listener, error) {
	if err := os.MkdirAll(filepath.Dir(s.cfg.SocketPath), 0o700); err != nil {
		return nil, err
	}
	if _, err := os.Stat(s.cfg.SocketPath); err == nil {
		if c, derr := net.DialTimeout("unix", s.cfg.SocketPath, 300*time.Millisecond); derr == nil {
			_ = c.Close()
			return nil, fmt.Errorf("sidecar socket %s is already in use", s.cfg.SocketPath)
		}
		_ = os.Remove(s.cfg.SocketPath)
	}
	ln, err := net.Listen("unix", s.cfg.SocketPath)
	if err != nil {
		return nil, err
	}
	_ = os.Chmod(s.cfg.SocketPath, 0o600)
	return ln, nil
}

// watchdog re-creates the listener when the socket file disappears underneath
// it. The socket path belongs to the sidecar: it is the only thing a client
// can reach, and a vanished path (a purged temp directory, a manual unlink)
// leaves a running process that nobody can talk to.
func (s *Server) watchdog(interval time.Duration, stop <-chan struct{}) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			s.recoverSocket()
		}
	}
}

// recoverSocket re-creates the listener at the socket path when the path is
// gone. It never removes a socket file that another live sidecar answers on:
// listen refuses to hijack such a path.
func (s *Server) recoverSocket() {
	s.mu.RLock()
	stopping := s.stopping
	old := s.ln
	s.mu.RUnlock()
	if stopping || old == nil {
		return
	}
	if _, err := os.Stat(s.cfg.SocketPath); err == nil {
		return // the path is there: another sidecar or a restore owns it now
	}
	ln, err := s.listen()
	if err != nil {
		s.logger().Sub("Socket").Warnf("could not re-create the sidecar socket %s: %v", s.cfg.SocketPath, err)
		return
	}
	// The old listener unlinks its socket path when it closes. It must not
	// unlink the path the new listener just bound.
	keepSocketFile(old)
	s.mu.Lock()
	if s.stopping {
		s.mu.Unlock()
		_ = ln.Close()
		return
	}
	s.ln = ln
	s.mu.Unlock()
	// The old listener stops accepting; the connections it already accepted
	// keep working.
	_ = old.Close()
	go s.accept(ln)
	s.logger().Sub("Socket").Infof("re-created the sidecar socket %s", s.cfg.SocketPath)
}

// keepSocketFile stops a unix listener from unlinking its socket path when
// it closes. Go's net package removes the file by path, so a listener that
// closes late would delete the socket file of the listener that replaced it.
func keepSocketFile(ln net.Listener) {
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
}

// Close disconnects WhatsApp and closes the socket and databases.
func (s *Server) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.stopping = true
	if s.stopWatchdog != nil {
		close(s.stopWatchdog)
		s.stopWatchdog = nil
	}
	ln := s.ln
	client := s.client
	container := s.container
	meta := s.meta
	sock := s.cfg.SocketPath
	s.mu.Unlock()

	if ln != nil {
		// Only remove the socket file when nobody else owns it now.
		if c, derr := net.DialTimeout("unix", sock, 200*time.Millisecond); derr == nil {
			_ = c.Close()
			keepSocketFile(ln)
		}
		_ = ln.Close()
	}
	if client != nil {
		client.Disconnect()
	}
	if container != nil {
		_ = container.Close()
	}
	if meta != nil {
		_ = meta.Close()
	}
}

func (s *Server) connectWithRetry(ctx context.Context) {
	backoff := time.Second
	for {
		s.mu.RLock()
		if s.stopping || s.loggedOut {
			s.mu.RUnlock()
			return
		}
		client := s.client
		s.mu.RUnlock()
		if client == nil {
			return
		}
		if err := client.Connect(); err == nil {
			return
		} else {
			s.logger().Sub("App").Warnf("connect failed: %v; retrying in %s", err, backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

func (s *Server) accept(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go s.serve(c)
	}
}

// Request is one JSON line from the hub.
type Request struct {
	ID     any             `json:"id,omitempty"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

// Response answers a Request.
type Response struct {
	ID     any    `json:"id,omitempty"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

type conn struct {
	mu  sync.Mutex
	enc *json.Encoder
}

func (c *conn) write(v any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.enc.Encode(v)
}

func (s *Server) serve(nc net.Conn) {
	defer nc.Close()
	c := &conn{enc: json.NewEncoder(nc)}
	var cancels []func()
	defer func() {
		for _, f := range cancels {
			f()
		}
	}()
	dec := json.NewDecoder(nc)
	for {
		var req Request
		if err := dec.Decode(&req); err != nil {
			return
		}
		if req.Method == "subscribe" {
			cancel, err := s.subscribe(c, req.Params)
			if err != nil {
				c.write(Response{ID: req.ID, Error: err.Error()})
				continue
			}
			cancels = append(cancels, cancel)
			c.write(Response{ID: req.ID, Result: "subscribed"})
			continue
		}
		res, err := s.call(req.Method, req.Params)
		if err != nil {
			c.write(Response{ID: req.ID, Error: err.Error()})
		} else {
			c.write(Response{ID: req.ID, Result: res})
		}
	}
}

func (s *Server) call(method string, raw json.RawMessage) (any, error) {
	var p map[string]any
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &p)
	}
	switch method {
	case "status":
		return s.status(), nil
	case "health":
		return s.health(), nil
	case "chats":
		return s.chats(intParam(p, "limit"))
	case "messages":
		chat, _ := p["chat"].(string)
		if chat == "" {
			return nil, errors.New(`messages needs "chat"`)
		}
		limit := intParam(p, "limit")
		if limit <= 0 {
			limit = 50
		}
		if limit > 1000 {
			limit = 1000
		}
		var before int64
		switch v := p["before"].(type) {
		case float64:
			before = int64(v)
		case string:
			_, _ = fmt.Sscan(v, &before)
		}
		return s.messages(chat, limit, before)
	case "search":
		q, _ := p["query"].(string)
		if q == "" {
			return nil, errors.New(`search needs "query"`)
		}
		chat, _ := p["chat"].(string)
		return s.search(q, chat, intParam(p, "limit"))
	case "send", "reply":
		return s.send(p, method == "reply")
	case "mark_read":
		return s.markRead(p, true)
	case "mark_unread":
		return s.markRead(p, false)
	case "pair":
		return nil, errors.New("use `wa-sidecar pair` for pairing")
	default:
		return nil, fmt.Errorf("unknown method %q", method)
	}
}

func intParam(p map[string]any, key string) int {
	if v, ok := p[key].(float64); ok {
		return int(v)
	}
	return 0
}

func (s *Server) status() map[string]any {
	s.mu.RLock()
	client := s.client
	loggedOut := s.loggedOut
	s.mu.RUnlock()
	connected := client != nil && client.IsConnected()
	paired := client != nil && client.Store.ID != nil
	allowSend := s.cfg.AllowSend && !loggedOut
	return map[string]any{
		"connected":    connected,
		"send_allowed": allowSend,
		"logged_out":   loggedOut,
		// Paired means the session store holds a linked device. Connected
		// means the link is live right now: the two are different problems.
		"paired":  paired,
		"version": Version,
	}
}

func (s *Server) subscribe(c *conn, raw json.RawMessage) (func(), error) {
	var p struct {
		Events []string `json:"events"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &p)
	}
	allowed := map[string]bool{}
	if len(p.Events) == 0 {
		allowed["message"] = true
		allowed["mention"] = true
		allowed["reaction"] = true
	} else {
		for _, e := range p.Events {
			allowed[e] = true
		}
	}
	cancel := s.Subscribe(func(ev Event) {
		if allowed[ev.Event] {
			c.write(ev)
		}
	})
	return cancel, nil
}

// Subscribe registers an event listener and returns a cancel function.
func (s *Server) Subscribe(f func(Event)) func() {
	s.obsMu.Lock()
	id := s.obsID
	s.obsID++
	s.obs[id] = f
	s.obsMu.Unlock()
	return func() {
		s.obsMu.Lock()
		delete(s.obs, id)
		s.obsMu.Unlock()
	}
}

func (s *Server) emit(ev Event) {
	s.obsMu.Lock()
	fs := make([]func(Event), 0, len(s.obs))
	for _, f := range s.obs {
		fs = append(fs, f)
	}
	s.obsMu.Unlock()
	for _, f := range fs {
		f(ev)
	}
}

// PairOptions configures pairing.
type PairOptions struct {
	Phone string // E.164 phone number; empty means QR
	QR    bool   // force QR even if Phone is set
}

// Pair runs the pairing flow, emitting PairEvent values until linked or failed.
func (s *Server) Pair(ctx context.Context, opts PairOptions, emit func(PairEvent)) error {
	if err := s.Open(ctx); err != nil {
		return err
	}
	defer s.Close()
	s.mu.RLock()
	client := s.client
	already := client != nil && client.Store.ID != nil
	s.mu.RUnlock()
	if already {
		return errors.New("session already paired; refusing to re-pair")
	}

	qrChan, err := client.GetQRChannel(ctx)
	if err != nil {
		return err
	}
	if err := client.Connect(); err != nil {
		return err
	}

	done := make(chan error, 1)
	var once sync.Once

	go func() {
		for item := range qrChan {
			switch item.Event {
			case "code":
				if opts.Phone != "" && !opts.QR {
					continue
				}
				emit(PairEvent{Stage: "qr", Data: item.Code})
			case "success":
				once.Do(func() { done <- nil })
			case "timeout":
				once.Do(func() { done <- errors.New("pairing timed out; run `wa pair` again") })
			case "error":
				once.Do(func() { done <- fmt.Errorf("pairing: %w", item.Error) })
			}
		}
	}()

	if opts.Phone != "" && !opts.QR {
		time.Sleep(1500 * time.Millisecond)
		code, err := client.PairPhone(ctx, opts.Phone, true, whatsmeow.PairClientChrome, "Chrome (Mac OS)")
		if err != nil {
			return err
		}
		emit(PairEvent{Stage: "code", Code: code})
	}

	select {
	case err := <-done:
		if err != nil {
			return err
		}
		emit(PairEvent{Stage: "done", Message: "paired as " + client.Store.ID.String()})
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

var _ = appstate.BuildMarkChatAsRead
var _ = waHistorySync.HistorySync_INITIAL_BOOTSTRAP
var _ = waWeb.WebMessageInfo{}
var _ = uuid.NewString
