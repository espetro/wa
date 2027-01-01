package sidecar

import (
	"context"
	"errors"
	"fmt"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waCommon"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waSyncAction"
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
		contextInfo := &waE2E.ContextInfo{StanzaID: proto.String(replyTo)}
		// WhatsApp uses the participant and a minimal quoted message to render a
		// reply correctly, most visibly in groups. A TUI reply always targets a
		// local row, so that metadata is available; a raw CLI id may not be.
		if target, ok, err := s.storedMessageByID(replyTo); err == nil && ok {
			quotedText := target.text
			if quotedText == "" && target.mediaType != "" {
				quotedText = "[" + target.mediaType + "]"
			}
			contextInfo.QuotedMessage = &waE2E.Message{Conversation: proto.String(quotedText)}
			participant := target.contactID
			if participant != "" {
				if participantJID, parseErr := types.ParseJID(participant); parseErr == nil {
					participant = participantJID.ToNonAD().String()
				}
				contextInfo.Participant = proto.String(participant)
			}
		}
		msg = &waE2E.Message{
			ExtendedTextMessage: &waE2E.ExtendedTextMessage{
				Text:        proto.String(text),
				ContextInfo: contextInfo,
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

// pinChat pins or unpins one chat through WhatsApp app state. The local row
// changes only after the patch is accepted: the pin limit and other server
// rules belong to WhatsApp, not to a client-side guess.
func (s *Server) pinChat(p map[string]any, pinned bool) (any, error) {
	chatStr, _ := p["chat"].(string)
	if chatStr == "" {
		return nil, errors.New("pin_chat needs chat")
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	client, err := s.connectedClient()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := client.SendAppState(ctx, appstate.BuildPin(chatJID, pinned)); err != nil {
		return nil, err
	}
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db != nil {
		flag := 0
		if pinned {
			flag = 1
		}
		_, _ = db.Exec(`UPDATE conversations SET is_pinned = ? WHERE jid = ?`, flag, chatStr)
	}
	s.emit(Event{Event: "chats"})
	return map[string]any{"ok": true, "chat": chatStr, "pinned": pinned}, nil
}

// connectedClient is the common gate for the write methods. The send-mode
// switch governs user-visible sending; chat state mutations still require a
// live WhatsApp link because there is no meaningful offline form of them.
func (s *Server) connectedClient() (*whatsmeow.Client, error) {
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
	return client, nil
}

// deleteResult is the wire shape both delete modes return. Batch deletion is
// per-message on the wire, so a partial success is represented explicitly.
type deleteResult struct {
	OK      bool            `json:"ok"`
	Mode    string          `json:"mode"`
	Deleted []string        `json:"deleted"`
	Failed  []deleteFailure `json:"failed,omitempty"`
}

type deleteFailure struct {
	ID    string `json:"id"`
	Error string `json:"error"`
}

func idsParam(p map[string]any) []string {
	raw, ok := p["ids"].([]any)
	if !ok {
		if one, ok := p["id"].(string); ok && one != "" {
			return []string{one}
		}
		return nil
	}
	out := make([]string, 0, len(raw))
	seen := map[string]bool{}
	for _, item := range raw {
		id, ok := item.(string)
		if !ok || id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}

// deleteForMe deletes one or more local messages for this account only. The
// mutation format is not exposed as a whatsmeow helper; it follows the
// regular_high deleteMessageForMe mutation used by the other whatsmeow
// clients: version 3, unix-second message timestamps, and the group sender in
// the participant slot when there is one.
func (s *Server) deleteForMe(p map[string]any) (any, error) {
	chatStr, _ := p["chat"].(string)
	ids := idsParam(p)
	if chatStr == "" || len(ids) == 0 {
		return nil, errors.New("delete_for_me needs chat and ids")
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	client, err := s.connectedClient()
	if err != nil {
		return nil, err
	}
	result := deleteResult{Mode: "me", Deleted: []string{}}
	for _, id := range ids {
		m, ok, err := s.storedMessageByID(id)
		if err != nil {
			return nil, err
		}
		if !ok || m.chatID != chatStr {
			result.Failed = append(result.Failed, deleteFailure{ID: id, Error: "message not found"})
			continue
		}
		patch := deleteForMePatch(chatJID, m, id)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		err = client.SendAppState(ctx, patch)
		cancel()
		if err != nil {
			result.Failed = append(result.Failed, deleteFailure{ID: id, Error: err.Error()})
			continue
		}
		result.Deleted = append(result.Deleted, id)
	}
	if len(result.Deleted) > 0 {
		if err := s.deleteMessagesForMe(chatStr, result.Deleted); err != nil {
			return nil, err
		}
		s.emit(Event{Event: "messages_deleted", Messages: &MessagesEvent{Chat: chatStr, IDs: result.Deleted, Mode: "me"}})
		s.emit(Event{Event: "chats"})
	}
	result.OK = len(result.Failed) == 0
	return result, nil
}

// deleteForEveryone revokes one or more messages the user sent. WhatsApp is
// authoritative for the revocation window; the TUI uses a conservative age
// gate only to keep the likely-disabled option understandable.

func deleteForMePatch(chatJID types.JID, m storedMessage, id string) appstate.PatchInfo {
	fromMe := "0"
	if m.fromMe {
		fromMe = "1"
	}
	participant := "0"
	if !m.fromMe && chatJID.Server == types.GroupServer && m.contactID != "" {
		if sender, err := types.ParseJID(m.contactID); err == nil {
			participant = sender.ToNonAD().String()
		} else {
			participant = m.contactID
		}
	}
	return appstate.PatchInfo{
		Type: appstate.WAPatchRegularHigh,
		Mutations: []appstate.MutationInfo{{
			Index:   []string{appstate.IndexDeleteMessageForMe, chatJID.String(), id, fromMe, participant},
			Version: 3,
			Value: &waSyncAction.SyncActionValue{
				DeleteMessageForMeAction: &waSyncAction.DeleteMessageForMeAction{
					DeleteMedia:      proto.Bool(true),
					MessageTimestamp: proto.Int64(m.timestamp),
				},
			},
		}},
	}
}

func (s *Server) deleteForEveryone(p map[string]any) (any, error) {
	chatStr, _ := p["chat"].(string)
	ids := idsParam(p)
	if chatStr == "" || len(ids) == 0 {
		return nil, errors.New("delete_for_everyone needs chat and ids")
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	client, err := s.connectedClient()
	if err != nil {
		return nil, err
	}
	result := deleteResult{Mode: "everyone", Deleted: []string{}}
	for _, id := range ids {
		m, ok, err := s.storedMessageByID(id)
		if err != nil {
			return nil, err
		}
		if !ok || m.chatID != chatStr {
			result.Failed = append(result.Failed, deleteFailure{ID: id, Error: "message not found"})
			continue
		}
		if !m.fromMe {
			result.Failed = append(result.Failed, deleteFailure{ID: id, Error: "not sent by you"})
			continue
		}
		if m.revoked {
			result.Failed = append(result.Failed, deleteFailure{ID: id, Error: "already deleted"})
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		_, err = client.SendMessage(ctx, chatJID, client.BuildRevoke(chatJID, types.EmptyJID, types.MessageID(id)))
		cancel()
		if err != nil {
			result.Failed = append(result.Failed, deleteFailure{ID: id, Error: err.Error()})
			continue
		}
		result.Deleted = append(result.Deleted, id)
	}
	if len(result.Deleted) > 0 {
		if err := s.markMessagesRevoked(chatStr, result.Deleted); err != nil {
			return nil, err
		}
		s.emit(Event{Event: "messages_deleted", Messages: &MessagesEvent{Chat: chatStr, IDs: result.Deleted, Mode: "everyone"}})
		s.emit(Event{Event: "chats"})
	}
	result.OK = len(result.Failed) == 0
	return result, nil
}
