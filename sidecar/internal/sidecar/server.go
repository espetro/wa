// Package sidecar implements wa's whatsmeow backend: a loopback TCP NDJSON
// server (docs/SIDECAR.md) plus an 8-character pairing-code / QR flow.
//
// The server binds 127.0.0.1 on a free port and publishes the host, the port
// and a transport token in an endpoint file. Every connection presents the
// token before it may speak the protocol.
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

// DefaultAddrFile returns the sidecar's published loopback endpoint file.
//
// It is <state dir>/sidecar.addr unless WA_SIDECAR_ADDR says otherwise.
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
	SessionDB   string
	AllowSend   bool
	SendsPerMin int
	Debug       bool
	LogOut      io.Writer
	Now         func() time.Time
	// AddrFile is the file the server publishes its loopback endpoint in.
	// It holds the host, the port and the transport token.
	AddrFile string
	// Offline serves the metadata store without connecting to WhatsApp.
	//
	// The sidecar then answers the read methods from the store it has and
	// refuses the write methods: it is a reader over a snapshot, not a
	// client. Nothing is sent, so nothing can leak.
	Offline bool
}

// Server is the NDJSON sidecar.
type Server struct {
	cfg Config
	log waLog.Logger

	mu        sync.RWMutex
	container *sqlstore.Container
	device    *store.Device
	client    *whatsmeow.Client
	meta      *sql.DB
	ln        net.Listener
	closed    bool
	loggedOut bool
	// pair is the pairing session auth.login started, reported by auth.state.
	pair         pairSession
	reconnecting bool
	stopping     bool
	sessionDB    string
	// token is the transport token of the loopback endpoint.
	token string
	// done is closed when the server has been asked to stop.
	done     chan struct{}
	stopOnce sync.Once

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
	healthPermanent          bool

	sendMu    sync.Mutex
	sendTimes []time.Time

	// The directory sync from WhatsApp's group IQ: guarded so a flapping
	// reconnect cannot stack calls, and throttled to one a minute.
	directorySyncing bool
	directorySyncAt  time.Time

	// On-demand history requests to the primary phone. The response is a
	// history-sync notification correlated by the request message id when the
	// phone includes one, and by being the only request of its kind when it
	// does not. The anchors are the furthest back a chat has been backfilled,
	// including messages wa cannot render.
	historyMu        sync.Mutex
	recentRequest    *historyRequest
	backfillRequests map[string]*historyRequest
	backfillAnchors  map[string]backfillAnchor
	recentLastAt     time.Time
	recentFailures   int
	recentBlocked    time.Time
}

// New creates a Server (does not open the session or listen yet).
func New(cfg Config) *Server {
	if cfg.AddrFile == "" {
		cfg.AddrFile = DefaultAddrFile()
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
	return &Server{
		cfg:                   cfg,
		obs:                   make(map[int]func(Event)),
		done:                  make(chan struct{}),
		healthHistoryProgress: -1,
		backfillRequests:      make(map[string]*historyRequest),
		backfillAnchors:       make(map[string]backfillAnchor),
	}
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
	// The session database holds the device keys: the umask keeps every file
	// this process creates private, including the SQLite siblings.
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
	if err := initDirectorySchema(meta); err != nil {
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
	// SQLite created the database and its siblings with the process umask;
	// tighten them anyway, in case the store was already there.
	tightenSessionPerms(s.cfg.SessionDB)
	return nil
}

// Start connects to WhatsApp (if paired) and starts listening.
func (s *Server) Start(ctx context.Context) error {
	return s.startTCP(ctx)
}

// startTCP serves the NDJSON protocol on a loopback TCP endpoint.
//
// The sidecar binds 127.0.0.1 on an ephemeral port and publishes the port and
// a per-session token in the endpoint file. A TCP port has no 0600 mode, so
// the token is the access control: every connection presents it before it may
// speak.
func (s *Server) startTCP(ctx context.Context) error {
	// Refuse to hijack a live endpoint: another sidecar owns it.
	if addr, ok := ReadAddrFile(s.cfg.AddrFile); ok {
		if EndpointAlive(addr, 300*time.Millisecond) {
			return fmt.Errorf("sidecar endpoint %s:%d is already in use", addr.Host, addr.Port)
		}
		// A stale file of a dead sidecar is not an endpoint any more.
		_ = os.Remove(s.cfg.AddrFile)
	}
	ln, err := s.listenLoopback()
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
	if s.cfg.Offline {
		// Offline: the store is served, WhatsApp is not contacted. The
		// sidecar is a reader over what it already has.
		return nil
	}
	s.connectIfPaired(ctx)
	return nil
}

// listenLoopback binds 127.0.0.1 on a free port.
//
// The port is chosen by the operating system, so a port taken by another
// process is never mistaken for wa: the token check is what makes that safe,
// and the published endpoint file is the only source of truth for the port.
// A failed bind is retried a bounded number of times before it is reported.
func (s *Server) listenLoopback() (net.Listener, error) {
	const attempts = 5
	var err error
	for attempt := 1; attempt <= attempts; attempt++ {
		var ln net.Listener
		ln, err = net.Listen("tcp", "127.0.0.1:0")
		if err == nil {
			return ln, nil
		}
		s.logRefusal(fmt.Sprintf("the loopback bind failed (attempt %d/%d): %v", attempt, attempts, err))
		time.Sleep(100 * time.Millisecond)
	}
	return nil, fmt.Errorf("the sidecar could not bind a loopback port after %d attempts: %w", attempts, err)
}

// logRefusal writes a refusal to the log writer.
//
// A refused connection is always logged: the token is the access control, and
// a refusal means that something on the port is not this sidecar.
func (s *Server) logRefusal(reason string) {
	s.mu.RLock()
	out := s.cfg.LogOut
	s.mu.RUnlock()
	if out == nil {
		return
	}
	fmt.Fprintf(out, "sidecar: refused a connection: %s\n", reason)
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
	token := s.token
	client := s.client
	container := s.container
	meta := s.meta
	s.mu.Unlock()

	if ln != nil {
		_ = ln.Close()
	}
	// The published endpoint is gone with the listener: a client that reads
	// it now finds a dead port. It is removed only when this process
	// published it and the file still carries this server's token: `pair`
	// shares the path but never publishes, and a newer sidecar may have
	// written its own endpoint after ours died.
	if token != "" {
		if addr, ok := ReadAddrFile(s.cfg.AddrFile); ok && addr.Token == token {
			RemoveAddrFile(s.cfg.AddrFile)
		}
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
	// Auth is the transport token. The loopback endpoint has no 0600 mode to
	// keep it private, so every request repeats the token the connection
	// already presented.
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
	// The transport token is the access control of the loopback endpoint: a
	// connection that does not present it is dropped before it may speak the
	// protocol, and the refusal is logged.
	br := bufio.NewReader(nc)
	line, err := br.ReadString('\n')
	if err != nil {
		return
	}
	if !ValidHandshake(line, token) {
		s.logRefusal("the transport token was missing or wrong")
		_, _ = nc.Write([]byte(TransportDenied + "\n"))
		return
	}
	// The answer to the handshake tells the client that the token was
	// accepted. It is not part of the NDJSON framing: a client ignores it.
	if _, err := nc.Write([]byte(TransportOK + "\n")); err != nil {
		return
	}
	var source io.Reader = br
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
		if req.Auth != token {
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
		if s.cfg.Offline {
			return nil, errors.New("offline: sending is disabled")
		}
		return s.send(p, method == "reply")
	case "mark_read":
		return s.markRead(p, true)
	case "mark_unread":
		return s.markRead(p, false)
	case "archive":
		archive := true
		if v, ok := p["archive"].(bool); ok {
			archive = v
		}
		return s.archiveChat(p, archive)
	case "pin_chat":
		pinned := true
		if v, ok := p["pinned"].(bool); ok {
			pinned = v
		}
		return s.pinChat(p, pinned)
	case "delete_for_me":
		return s.deleteForMe(p)
	case "delete_for_everyone":
		return s.deleteForEveryone(p)
	case "refresh":
		return s.refreshRecent(p)
	case "backfill":
		return s.backfillChat(p)
	case "sync":
		return s.sync()
	case "contacts":
		return s.contacts(intParam(p, "limit"))
	case "groups":
		return s.groups(intParam(p, "limit"))
	case "group.info":
		group, _ := p["group"].(string)
		return s.groupInfo(group)
	case "group.participants":
		group, _ := p["group"].(string)
		return s.participants(group)
	case "communities":
		return s.communities(intParam(p, "limit"))
	case "community.info":
		community, _ := p["community"].(string)
		return s.communityInfo(community)
	case "snapshot.export":
		return s.snapshotExport(p)
	case "snapshot.import":
		return s.snapshotImport(p)
	case "auth.state":
		return s.authView(), nil
	case "auth.login":
		return s.authLogin(p)
	case "auth.logout":
		return s.authLogout()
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
	// Paired means the session store holds a linked device. Connected means
	// WhatsApp is reachable right now. The two are different problems.
	paired := client != nil && client.Store != nil && client.Store.ID != nil
	return map[string]any{
		"connected":    connected,
		"send_allowed": allowSend,
		"logged_out":   loggedOut,
		"paired":       paired,
		"version":      Version,
		// Offline is a mode, not a fault: the store is served and
		// WhatsApp is not contacted.
		"offline": s.cfg.Offline,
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
				once.Do(func() { done <- fmt.Errorf("pairing: %v", item.Error) })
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
