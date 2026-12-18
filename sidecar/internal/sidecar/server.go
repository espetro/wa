// Package sidecar implements wa's whatsmeow backend: a Unix-socket NDJSON
// server (docs/SIDECAR.md) plus an 8-character pairing-code / QR flow.
//
// Session and message metadata live in wa-owned paths under XDG_STATE_HOME/wa
// (or ~/Library/Application Support/wa on macOS). It never reads or writes
// whatsapp-tui's paths unless the user explicitly migrates with `wa migrate`.
package sidecar

import (
	"bufio"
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
// On Windows the runtime dir is per user under the state dir.
func SocketPath() string {
	return DefaultPaths().SocketPath()
}

// DefaultAddrFile returns the sidecar's published loopback endpoint file.
//
// It is empty on macOS and Linux, where the sidecar serves a unix socket,
// and <state dir>/sidecar.addr on Windows.
func DefaultAddrFile() string {
	return DefaultPaths().AddrFile()
}

// StateDir returns wa's state directory (never whatsapp-tui's).
func StateDir() string {
	return DefaultPaths().StateDir()
}

// DefaultSessionDB returns the wa-owned whatsmeow session.db path.
func DefaultSessionDB() string {
	return DefaultPaths().SessionDB()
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
	// AddrFile, when set, makes the server serve a loopback TCP endpoint and
	// publish its port and token in that file instead of serving a unix
	// socket. It is empty on macOS and Linux, where the socket's 0600 mode
	// is the access control.
	AddrFile string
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
	// token is the transport token of the loopback endpoint; empty on a
	// unix socket.
	token string
	// done is closed when the server has been asked to stop.
	done     chan struct{}
	stopOnce sync.Once

	obsMu sync.Mutex
	obs   map[int]func(Event)
	obsID int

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
	return &Server{cfg: cfg, obs: make(map[int]func(Event)), done: make(chan struct{})}
}

// Done is closed when the server has been asked to stop.
func (s *Server) Done() <-chan struct{} {
	return s.done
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
	if err := os.MkdirAll(filepath.Dir(s.cfg.SessionDB), 0o700); err != nil {
		return err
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

// Start connects to WhatsApp (if paired) and starts listening.
func (s *Server) Start(ctx context.Context) error {
	if s.cfg.AddrFile != "" {
		return s.startTCP(ctx)
	}
	return s.startUnix(ctx)
}

// startUnix serves the NDJSON protocol on a unix socket.
//
// The socket's 0600 mode is the access control: only the user can open it.
func (s *Server) startUnix(ctx context.Context) error {
	if err := os.MkdirAll(filepath.Dir(s.cfg.SocketPath), 0o700); err != nil {
		return err
	}
	// Only unlink a stale socket file: if another live sidecar owns the path,
	// refuse to hijack it.
	if _, err := os.Stat(s.cfg.SocketPath); err == nil {
		if c, derr := net.DialTimeout("unix", s.cfg.SocketPath, 300*time.Millisecond); derr == nil {
			_ = c.Close()
			return fmt.Errorf("sidecar socket %s is already in use", s.cfg.SocketPath)
		}
		_ = os.Remove(s.cfg.SocketPath)
	}
	ln, err := net.Listen("unix", s.cfg.SocketPath)
	if err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		// Windows has no POSIX modes: a 0600 chmod there only toggles the
		// read-only attribute, and the per-user directory ACL is the access
		// control.
		_ = os.Chmod(s.cfg.SocketPath, 0o600)
	}
	s.mu.Lock()
	s.ln = ln
	s.mu.Unlock()
	go s.accept()
	s.connectIfPaired(ctx)
	return nil
}

// startTCP serves the NDJSON protocol on a loopback TCP endpoint.
//
// Windows has no unix socket to serve on, so the sidecar binds 127.0.0.1 on
// an ephemeral port and publishes the port and a per-session token in the
// address file. A Windows socket has no 0600 mode, so the token is the
// access control: every connection presents it before it may speak.
func (s *Server) startTCP(ctx context.Context) error {
	// Refuse to hijack a live endpoint, exactly like a live unix socket is
	// never taken over: another sidecar owns it.
	if addr, ok := ReadAddrFile(s.cfg.AddrFile); ok {
		if EndpointAlive(addr, 300*time.Millisecond) {
			return fmt.Errorf("sidecar endpoint %s:%d is already in use", addr.Host, addr.Port)
		}
		// A stale file of a dead sidecar is not an endpoint any more.
		_ = os.Remove(s.cfg.AddrFile)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	port := 0
	if ta, ok := ln.Addr().(*net.TCPAddr); ok {
		port = ta.Port
	}
	if port <= 0 {
		_ = ln.Close()
		return fmt.Errorf("the sidecar could not bind a loopback port")
	}
	token, err := NewToken()
	if err != nil {
		_ = ln.Close()
		return err
	}
	if err := WriteAddrFile(s.cfg.AddrFile, Address{Host: "127.0.0.1", Port: port, Token: token}); err != nil {
		_ = ln.Close()
		return err
	}
	s.mu.Lock()
	s.ln = ln
	s.token = token
	s.mu.Unlock()
	go s.accept()
	s.connectIfPaired(ctx)
	return nil
}

// connectIfPaired connects to WhatsApp when the device is already linked.
func (s *Server) connectIfPaired(ctx context.Context) {
	s.mu.RLock()
	client := s.client
	paired := client != nil && client.Store.ID != nil
	s.mu.RUnlock()
	if paired {
		go s.connectWithRetry(ctx)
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
	ln := s.ln
	client := s.client
	container := s.container
	meta := s.meta
	sock := s.cfg.SocketPath
	s.mu.Unlock()

	if ln != nil {
		_ = ln.Close()
		_ = os.Remove(sock)
	}
	if s.cfg.AddrFile != "" {
		// The published endpoint is gone with the listener: a client that
		// reads it now finds a dead port.
		RemoveAddrFile(s.cfg.AddrFile)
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

func (s *Server) accept() {
	for {
		c, err := s.ln.Accept()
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
	// Auth is the transport token. The loopback endpoint has no 0600 mode
	// to keep it private, so every request repeats the token the
	// connection already presented.
	Auth string `json:"auth,omitempty"`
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
	s.mu.RLock()
	token := s.token
	s.mu.RUnlock()
	var source io.Reader = nc
	if token != "" {
		// The transport token is the access control of the loopback
		// endpoint: a connection that does not present it is dropped
		// before it may speak the protocol.
		br := bufio.NewReader(nc)
		line, err := br.ReadString('\n')
		if err != nil {
			return
		}
		if !ValidHandshake(line, token) {
			return
		}
		source = br
	}
	c := &conn{enc: json.NewEncoder(nc)}
	var cancels []func()
	defer func() {
		for _, f := range cancels {
			f()
		}
	}()
	dec := json.NewDecoder(source)
	for {
		var req Request
		if err := dec.Decode(&req); err != nil {
			return
		}
		if token != "" && req.Auth != token {
			c.write(Response{ID: req.ID, Error: "invalid transport token"})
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
	case "shutdown":
		// The hub stops its sidecar over the protocol: a signal is not
		// deliverable on every platform, and a request is.
		s.requestShutdown()
		return "stopping", nil
	default:
		return nil, fmt.Errorf("unknown method %q", method)
	}
}

// requestShutdown asks the server to stop. It is safe to call twice.
func (s *Server) requestShutdown() {
	s.stopOnce.Do(func() {
		close(s.done)
	})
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
	allowSend := s.cfg.AllowSend && !loggedOut
	return map[string]any{
		"connected":    connected,
		"send_allowed": allowSend,
		"logged_out":   loggedOut,
		"version":      Version,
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
