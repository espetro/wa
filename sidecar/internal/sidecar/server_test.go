package sidecar

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSidecarProtocolOffline(t *testing.T) {
	dir := shortTempDir(t)
	addrFile := filepath.Join(dir, "sidecar.addr")
	db := filepath.Join(dir, "session.db")

	srv := New(Config{
		AddrFile:  addrFile,
		SessionDB: db,
		AllowSend: false,
	})
	ctx := context.Background()
	if err := srv.Open(ctx); err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	// Seed synthetic metadata directly (no WhatsApp network).
	tx, err := srv.meta.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.upsertConversation(tx, Chat{
		Chat: "15550000001@s.whatsapp.net", Name: "Synthetic Ana", LastTime: 1700000100, Preview: "hello", Unread: 1,
	}); err != nil {
		t.Fatal(err)
	}
	if err := srv.upsertMessage(tx, storedMessage{
		id: "m1", chatID: "15550000001@s.whatsapp.net", contactID: "15550000001@s.whatsapp.net",
		contactName: "Synthetic Ana", contactShort: "Synthetic Ana", timestamp: 1700000100, text: "hello world",
	}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	addr, ok := ReadAddrFile(addrFile)
	if !ok {
		t.Fatal("the sidecar published no readable address file")
	}
	c, err := net.Dial("tcp", net.JoinHostPort(addr.Host, itoa(addr.Port)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if _, err := c.Write([]byte(HandshakeLine(addr.Token) + "\n")); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	line, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("read the handshake answer: %v", err)
	}
	if strings.TrimSpace(line) != TransportOK {
		t.Fatalf("the handshake was refused: %q", strings.TrimSpace(line))
	}
	enc := json.NewEncoder(c)
	dec := json.NewDecoder(br)

	call := func(id int, method string, params map[string]any) Response {
		t.Helper()
		if err := enc.Encode(Request{ID: id, Method: method, Params: mustJSON(t, params), Auth: addr.Token}); err != nil {
			t.Fatal(err)
		}
		_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
		var resp Response
		if err := dec.Decode(&resp); err != nil {
			t.Fatalf("decode %s: %v", method, err)
		}
		return resp
	}

	st := call(1, "status", nil)
	if st.Error != "" {
		t.Fatalf("status error: %s", st.Error)
	}
	stBytes, _ := json.Marshal(st.Result)
	var status struct {
		Connected   bool `json:"connected"`
		SendAllowed bool `json:"send_allowed"`
	}
	if err := json.Unmarshal(stBytes, &status); err != nil {
		t.Fatal(err)
	}
	if status.Connected || status.SendAllowed {
		t.Fatalf("expected offline, send disallowed: %+v", status)
	}

	ch := call(2, "chats", map[string]any{"limit": 10})
	chBytes, _ := json.Marshal(ch.Result)
	var chats []Chat
	if err := json.Unmarshal(chBytes, &chats); err != nil {
		t.Fatal(err)
	}
	if len(chats) != 1 || chats[0].Name != "Synthetic Ana" {
		t.Fatalf("unexpected chats: %+v", chats)
	}

	ms := call(3, "messages", map[string]any{"chat": "15550000001@s.whatsapp.net"})
	msBytes, _ := json.Marshal(ms.Result)
	var msgs []Message
	if err := json.Unmarshal(msBytes, &msgs); err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || msgs[0].Text != "hello world" {
		t.Fatalf("unexpected messages: %+v", msgs)
	}

	sr := call(4, "search", map[string]any{"query": "hello"})
	srBytes, _ := json.Marshal(sr.Result)
	var hits []Message
	if err := json.Unmarshal(srBytes, &hits); err != nil {
		t.Fatal(err)
	}
	if len(hits) != 1 || hits[0].ID != "m1" {
		t.Fatalf("unexpected search hits: %+v", hits)
	}

	snd := call(5, "send", map[string]any{"chat": "15550000001@s.whatsapp.net", "text": "nope"})
	if snd.Error == "" {
		t.Fatal("expected send to be refused when allow_send is false")
	}
}

func TestSidecarRefusesALiveEndpointHijack(t *testing.T) {
	dir := shortTempDir(t)
	addrFile := filepath.Join(dir, "sidecar.addr")
	srv := New(Config{AddrFile: addrFile, SessionDB: filepath.Join(dir, "session.db")})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	if _, ok := ReadAddrFile(addrFile); !ok {
		t.Fatal("the sidecar published no readable address file")
	}

	other := New(Config{AddrFile: addrFile, SessionDB: filepath.Join(dir, "other.db")})
	if err := other.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	defer other.Close()
	if err := other.Start(context.Background()); err == nil {
		t.Fatal("expected Start to refuse an already-live endpoint")
	}
}

func TestCloseKeepsAnEndpointFileItDidNotPublish(t *testing.T) {
	dir := shortTempDir(t)
	addrFile := filepath.Join(dir, "sidecar.addr")

	// The serving sidecar owns the endpoint file.
	srv := New(Config{AddrFile: addrFile, SessionDB: filepath.Join(dir, "session.db")})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer srv.Close()

	// A pair run shares the default endpoint path but never publishes it.
	// Its Close must not delete the serving sidecar's endpoint file.
	pair := New(Config{AddrFile: addrFile, SessionDB: filepath.Join(dir, "pair.db")})
	if err := pair.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	pair.Close()
	if _, ok := ReadAddrFile(addrFile); !ok {
		t.Fatal("the pair run removed the serving sidecar's endpoint file")
	}

	// And the serving sidecar's own Close still removes it.
	srv.Close()
	if _, ok := ReadAddrFile(addrFile); ok {
		t.Fatal("the serving sidecar left its endpoint file behind")
	}
}

func TestRecordMessageStoresAnOutgoingMessage(t *testing.T) {
	dir := shortTempDir(t)
	srv := New(Config{AddrFile: filepath.Join(dir, "sidecar.addr"), SessionDB: filepath.Join(dir, "session.db")})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	// What `send` records after the wire accepts a message: the row `messages`
	// serves and the conversation preview both have to carry it.
	srv.recordMessage(storedMessage{
		id: "sent-1", chatID: "15550000001@s.whatsapp.net",
		contactName: "You", contactShort: "You", timestamp: 1700000200,
		fromMe: true, text: "on my way",
	}, "Synthetic Ana", false)

	msgs, err := srv.messagesOf("15550000001@s.whatsapp.net", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || !msgs[0].FromMe || msgs[0].Text != "on my way" {
		t.Fatalf("unexpected messages: %+v", msgs)
	}
	chats, err := srv.conversations(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(chats) != 1 || chats[0].Preview != "on my way" || chats[0].Unread != 0 {
		t.Fatalf("unexpected conversations: %+v", chats)
	}
}

func TestExtractMessageContent(t *testing.T) {
	text, media := extractMessageContent(nil)
	if text != "" || media != "" {
		t.Fatalf("nil message: %q %q", text, media)
	}
}

// shortTempDir keeps the endpoint file path short, which t.TempDir's long
// names can make awkward on macOS.
func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "wa-sc-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	if v == nil {
		return nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

var _ = bufio.NewReader
