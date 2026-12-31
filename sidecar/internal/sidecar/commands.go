package sidecar

import (
	"context"
	"errors"
	"fmt"
	"time"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

func (s *Server) chats(limit int) ([]Chat, error) {
	chats, err := s.conversations(limit)
	if err != nil {
		return nil, err
	}
	for i := range chats {
		if chats[i].Name == "" {
			if jid, err := types.ParseJID(chats[i].Chat); err == nil {
				chats[i].Name = s.chatName(context.Background(), jid)
			}
		}
	}
	return chats, nil
}

func (s *Server) messages(chat string, limit int, before int64) ([]Message, error) {
	msgs, err := s.messagesOf(chat, limit, before)
	if err != nil {
		return nil, err
	}
	if jid, err := types.ParseJID(chat); err == nil {
		name := s.chatName(context.Background(), jid)
		for i := range msgs {
			msgs[i].ChatName = name
		}
	}
	return msgs, nil
}

func (s *Server) search(query, chat string, limit int) ([]Message, error) {
	msgs, err := s.searchMessages(query, chat, limit)
	if err != nil {
		return nil, err
	}
	names := map[string]string{}
	for i := range msgs {
		name, ok := names[msgs[i].Chat]
		if !ok {
			name = msgs[i].Chat
			if jid, err := types.ParseJID(msgs[i].Chat); err == nil {
				name = s.chatName(context.Background(), jid)
			}
			names[msgs[i].Chat] = name
		}
		msgs[i].ChatName = name
	}
	return msgs, nil
}

func (s *Server) allowSend() error {
	s.mu.RLock()
	client := s.client
	loggedOut := s.loggedOut
	s.mu.RUnlock()
	if !s.cfg.AllowSend {
		return errors.New("sending is disabled on the sidecar (WA_SIDECAR_ALLOW_SEND=1 to enable)")
	}
	if loggedOut {
		return errors.New("logged out of WhatsApp; run `wa pair` to re-link")
	}
	if client == nil || !client.IsConnected() {
		return errors.New("not connected to WhatsApp")
	}
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	now := s.cfg.Now()
	cutoff := now.Add(-time.Minute)
	kept := s.sendTimes[:0]
	for _, t := range s.sendTimes {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	s.sendTimes = kept
	if len(s.sendTimes) >= s.cfg.SendsPerMin {
		return errors.New("sidecar send rate limit exceeded")
	}
	s.sendTimes = append(s.sendTimes, now)
	return nil
}

func (s *Server) send(p map[string]any, reply bool) (any, error) {
	if err := s.allowSend(); err != nil {
		return nil, err
	}
	chatStr, _ := p["chat"].(string)
	text, _ := p["text"].(string)
	replyTo, _ := p["reply_to"].(string)
	if chatStr == "" || text == "" {
		return nil, errors.New("send needs chat and text")
	}
	if reply && replyTo == "" {
		return nil, errors.New(`reply needs "reply_to"`)
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	msg := &waE2E.Message{Conversation: proto.String(text)}
	if replyTo != "" {
		msg = &waE2E.Message{
			ExtendedTextMessage: &waE2E.ExtendedTextMessage{
				Text: proto.String(text),
				ContextInfo: &waE2E.ContextInfo{
					StanzaID: proto.String(replyTo),
				},
			},
		}
	}
	s.mu.RLock()
	client := s.client
	s.mu.RUnlock()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	resp, err := client.SendMessage(ctx, chatJID, msg)
	if err != nil {
		return nil, err
	}
	// The wire does not echo our own send back through events.Message, so the
	// message is recorded here: without it `messages` never returns it and no
	// subscriber hears about it until a history sync happens to carry it.
	ts := resp.Timestamp.Unix()
	if ts <= 0 {
		ts = time.Now().Unix()
	}
	s.recordMessage(storedMessage{
		id:           resp.ID,
		chatID:       chatJID.String(),
		contactName:  "You",
		contactShort: "You",
		timestamp:    ts,
		fromMe:       true,
		text:         text,
		quotedID:     replyTo,
	}, s.chatName(context.Background(), chatJID), false)
	return map[string]any{"id": resp.ID, "timestamp": ts}, nil
}

func (s *Server) markRead(p map[string]any, read bool) (any, error) {
	chatStr, _ := p["chat"].(string)
	if chatStr == "" {
		return nil, errors.New("mark_read needs chat")
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	s.mu.RLock()
	client := s.client
	db := s.meta
	s.mu.RUnlock()
	if db != nil {
		if read {
			_, _ = db.Exec(`UPDATE conversations SET unread = 0, mentioned = 0 WHERE jid = ?`, chatStr)
		} else {
			_, _ = db.Exec(`UPDATE conversations SET unread = 1 WHERE jid = ?`, chatStr)
		}
	}
	if client != nil && client.IsConnected() {
		var lastTS time.Time
		var lastKey *waCommon.MessageKey
		if read {
			var id string
			var ts int64
			var fromMe bool
			if db != nil {
				_ = db.QueryRow(`SELECT id, timestamp, from_me FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT 1`, chatStr).Scan(&id, &ts, &fromMe)
				if id != "" {
					lastTS = time.Unix(ts, 0)
					lastKey = &waCommon.MessageKey{RemoteJID: proto.String(chatStr), FromMe: proto.Bool(fromMe), ID: proto.String(id)}
				}
			}
			if lastKey != nil {
				_ = client.SendAppState(context.Background(), appstate.BuildMarkChatAsRead(chatJID, true, lastTS, lastKey))
			}
		}
	}
	return "ok", nil
}

// sync forces a full app-state resync against WhatsApp: pins, archives,
// mutes, read marks, labels and blocks are refetched for every collection,
// then the group directory is refreshed. It is the "refresh" a user asks
// for when the chat list disagrees with the phone. Per-collection failures
// (rate limits, offline collections) are reported, not fatal.
func (s *Server) sync() (any, error) {
	s.mu.RLock()
	client := s.client
	loggedOut := s.loggedOut
	s.mu.RUnlock()
	if loggedOut {
		return nil, errors.New("logged out of WhatsApp; run `wa pair` to re-link")
	}
	if client == nil || !client.IsConnected() {
		return nil, errors.New("not connected to WhatsApp")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	failed := []string{}
	for _, name := range appstate.AllPatchNames {
		if err := client.FetchAppState(ctx, name, true, false); err != nil {
			failed = append(failed, fmt.Sprintf("%s: %v", name, err))
		}
	}
	// Group names, topics and community membership come from their own IQs,
	// not app state: refresh the directory in the background like a connect.
	go s.syncGroupsFromWhatsApp()
	s.emit(Event{Event: "chats"})
	return map[string]any{"synced": true, "failed": failed}, nil
}

// archiveChat archives or unarchives one chat.
//
// The archive flag is WhatsApp app state, so it travels to the phone the
// same way the read receipt does: the local store is updated first, and the
// app state patch goes out when the client is connected. The patch needs the
// last message of the chat, because that is what the app state keys on.
func (s *Server) archiveChat(p map[string]any, archive bool) (any, error) {
	chatStr, _ := p["chat"].(string)
	if chatStr == "" {
		return nil, errors.New("archive needs chat")
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	s.mu.RLock()
	client := s.client
	db := s.meta
	s.mu.RUnlock()
	if db != nil {
		flag := 0
		if archive {
			flag = 1
		}
		_, _ = db.Exec(`UPDATE conversations SET is_archived = ? WHERE jid = ?`, flag, chatStr)
	}
	if client != nil && client.IsConnected() {
		var lastTS time.Time
		var lastKey *waCommon.MessageKey
		if db != nil {
			var id string
			var ts int64
			var fromMe bool
			_ = db.QueryRow(`SELECT id, timestamp, from_me FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT 1`, chatStr).Scan(&id, &ts, &fromMe)
			if id != "" {
				lastTS = time.Unix(ts, 0)
				lastKey = &waCommon.MessageKey{RemoteJID: proto.String(chatStr), FromMe: proto.Bool(fromMe), ID: proto.String(id)}
			}
		}
		_ = client.SendAppState(context.Background(), appstate.BuildArchive(chatJID, archive, lastTS, lastKey))
	}
	return "ok", nil
}
