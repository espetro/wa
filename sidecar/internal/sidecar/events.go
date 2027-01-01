package sidecar

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// Event is an id-less JSON line pushed after `subscribe`.
type Event struct {
	Event    string         `json:"event"`
	Message  *Message       `json:"message,omitempty"`
	Reaction *ReactionEvent `json:"reaction,omitempty"`
	Messages *MessagesEvent `json:"messages,omitempty"`
}

// MessagesEvent is a batch mutation of stored messages. Mode "me" means the
// rows were removed locally; mode "everyone" means they remain as tombstones.
type MessagesEvent struct {
	Chat string   `json:"chat"`
	IDs  []string `json:"ids"`
	Mode string   `json:"mode"`
}

// ReactionEvent is a reaction added or removed on a message.
type ReactionEvent struct {
	Chat       string `json:"chat"`
	ChatName   string `json:"chat_name"`
	MessageID  string `json:"message_id"`
	Sender     string `json:"sender"`
	SenderName string `json:"sender_name"`
	Emoji      string `json:"emoji"`
	FromMe     bool   `json:"from_me"`
}

// PairEvent is a staged pairing progress record.
type PairEvent struct {
	Stage   string `json:"stage"`
	Code    string `json:"code,omitempty"`
	Data    string `json:"data,omitempty"`
	Message string `json:"message,omitempty"`
}

func (s *Server) handleEvent(raw any) {
	switch v := raw.(type) {
	case *events.Message:
		s.handleMessage(v)
	case *events.Connected:
		s.mu.Lock()
		s.reconnecting = false
		s.healthEverConnected = true
		s.healthLastConnected = s.healthNow()
		s.healthReconnectAttempts = 0
		s.healthReconnectNextAt = time.Time{}
		s.healthReconnectBackoffMs = 0
		// A link that came back up is a link that works: the permanent
		// failure that kept it down is over.
		s.healthPermanent = false
		s.mu.Unlock()
		s.healthSetState(healthReady)
		s.logger().Sub("App").Infof("connected")
		// The group directory learns names, topics and community membership
		// from WhatsApp itself; without this pass the tables stay empty.
		go s.syncGroupsFromWhatsApp()
	case *events.Disconnected:
		s.mu.Lock()
		should := !s.loggedOut && !s.reconnecting && !s.stopping
		if should {
			s.reconnecting = true
		}
		s.healthLastDisconnect = s.healthNow()
		s.mu.Unlock()
		if should {
			s.healthSetState(healthReconnecting)
			go s.reconnect()
		}
	case *events.LoggedOut:
		s.mu.Lock()
		s.loggedOut = true
		s.mu.Unlock()
		s.healthSetState(healthLoggedOut)
		s.healthSetError("logged_out", "WhatsApp logged this device out; wa never re-pairs on its own", true)
		s.logger().Sub("App").Errorf("logged out: %s", v.Reason.String())
	case *events.HistorySync:
		if v.Data != nil {
			s.mu.Lock()
			s.healthHistoryChunks++
			s.healthHistoryLastAt = s.healthNow()
			if v.Data.Progress != nil {
				s.healthHistoryProgress = int(*v.Data.Progress)
			}
			s.mu.Unlock()
			syncType := v.Data.GetSyncType()
			if syncType == waHistorySync.HistorySync_ON_DEMAND || syncType == waHistorySync.HistorySync_RECENT_CONVERSATIONS_ON_DEMAND {
				// On-demand payloads are small, and the caller is waiting for a
				// truthful imported count. Import them synchronously and complete
				// the matching request instead of treating them like an initial
				// history chunk.
				stats := s.processHistorySync(v.Data)
				s.completeHistoryRequest(v, stats)
				s.emit(Event{Event: "chats"})
			} else {
				go s.processHistorySync(v.Data)
			}
		}
	case *events.OfflineSyncPreview:
		s.mu.Lock()
		s.healthOfflinePending = v.Total
		s.healthOfflineDone = false
		s.mu.Unlock()
	case *events.OfflineSyncCompleted:
		s.mu.Lock()
		s.healthOfflinePending = 0
		s.healthOfflineDone = true
		s.mu.Unlock()
	case *events.KeepAliveTimeout:
		s.mu.Lock()
		s.healthKeepAliveErrors++
		s.mu.Unlock()
	case *events.KeepAliveRestored:
		s.mu.Lock()
		s.healthKeepAliveLastOK = s.healthNow()
		s.mu.Unlock()
	case *events.StreamReplaced:
		s.healthSetError("stream_replaced", "another client took over this session", true)
	case *events.ClientOutdated:
		s.healthSetError("client_outdated", "WhatsApp rejected this client version", true)
	case *events.TemporaryBan:
		s.healthSetError("temporary_ban", "WhatsApp temporarily banned this account", true)
	case *events.ConnectFailure:
		s.healthSetError("connect_failure", "the connection to WhatsApp failed: "+v.Reason.String(), false)
	case *events.Contact, *events.PushName:
		// Contact names are resolved lazily from client.Store.Contacts.
	case *events.Pin:
		s.applyChatPatch(v.JID, "is_pinned", boolInt(v.Action.GetPinned()))
	case *events.DeleteForMe:
		// A delete-for-me made on another linked device removes the local row
		// here too. It leaves no tombstone, unlike a revoke.
		s.mu.RLock()
		db := s.meta
		s.mu.RUnlock()
		if db != nil {
			chat := v.ChatJID.ToNonAD().String()
			_, _ = db.Exec(`DELETE FROM messages WHERE chat_id = ? AND id = ?`, chat, v.MessageID)
			_, _ = db.Exec(`DELETE FROM reactions WHERE msg_id = ?`, v.MessageID)
			s.emit(Event{Event: "messages_deleted", Messages: &MessagesEvent{Chat: chat, IDs: []string{v.MessageID}, Mode: "me"}})
			s.emit(Event{Event: "chats"})
		}
	case *events.Archive:
		s.applyChatPatch(v.JID, "is_archived", boolInt(v.Action.GetArchived()))
	case *events.Mute:
		mutedUntil := int64(0)
		if v.Action.GetMuted() {
			mutedUntil = v.Action.GetMuteEndTimestamp()
		}
		s.applyChatPatch(v.JID, "muted_until", mutedUntil)
	case *events.MarkChatAsRead:
		s.applyChatReadState(v.JID, v.Action.GetRead())
	case *events.AppStateSyncComplete:
		// One batched signal per sync: the chat list may have learned pins,
		// archives, read marks and mutes, so subscribers re-read it once
		// instead of once per patch.
		s.emit(Event{Event: "chats"})
	}
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// applyChatPatch writes one app-state-driven column on the conversation row.
// The JID arrives in whichever form WhatsApp sent it, so both the raw and
// the non-AD form are tried: the store keeps whichever one history sync used.
func (s *Server) applyChatPatch(jid types.JID, column string, value any) {
	if jid.IsEmpty() {
		return
	}
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return
	}
	a, b := jid.String(), jid.ToNonAD().String()
	if a == b {
		_, _ = db.Exec(fmt.Sprintf(`UPDATE conversations SET %s = ? WHERE jid = ?`, column), value, a)
		return
	}
	_, _ = db.Exec(fmt.Sprintf(`UPDATE conversations SET %s = ? WHERE jid IN (?, ?)`, column), value, a, b)
}

// applyChatReadState mirrors a mark-read or mark-unread app-state patch:
// reading clears the badge and the mention flag, unreading raises the badge.
func (s *Server) applyChatReadState(jid types.JID, read bool) {
	if jid.IsEmpty() {
		return
	}
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return
	}
	a, b := jid.String(), jid.ToNonAD().String()
	unread, mentioned := 1, 0
	if read {
		unread, mentioned = 0, 0
	}
	if a == b {
		_, _ = db.Exec(`UPDATE conversations SET unread = ?, mentioned = ? WHERE jid = ?`, unread, mentioned, a)
		return
	}
	_, _ = db.Exec(`UPDATE conversations SET unread = ?, mentioned = ? WHERE jid IN (?, ?)`, unread, mentioned, a, b)
}

func (s *Server) reconnect() {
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
			s.mu.Lock()
			s.reconnecting = false
			s.healthReconnectAttempts = 0
			s.healthReconnectNextAt = time.Time{}
			s.healthReconnectBackoffMs = 0
			s.mu.Unlock()
			return
		}
		s.mu.Lock()
		s.healthReconnectAttempts++
		s.healthReconnectBackoffMs = backoff.Milliseconds()
		s.healthReconnectNextAt = s.healthNow().Add(backoff)
		s.mu.Unlock()
		time.Sleep(backoff)
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

func (s *Server) pnForLID(ctx context.Context, jid types.JID) types.JID {
	if jid.Server != types.HiddenUserServer {
		return jid
	}
	s.mu.RLock()
	client := s.client
	s.mu.RUnlock()
	if client == nil || client.Store == nil || client.Store.LIDs == nil {
		return jid
	}
	if pn, err := client.Store.LIDs.GetPNForLID(ctx, jid.ToNonAD()); err == nil && !pn.IsEmpty() {
		return pn.ToNonAD()
	}
	return jid
}

func (s *Server) canonicalSource(ctx context.Context, src *types.MessageSource) {
	if !src.IsGroup && src.Chat.Server == types.HiddenUserServer {
		chat := s.pnForLID(ctx, src.Chat)
		if chat.Server == types.HiddenUserServer {
			switch {
			case !src.IsFromMe && src.SenderAlt.Server == types.DefaultUserServer:
				chat = src.SenderAlt.ToNonAD()
			case src.IsFromMe && src.RecipientAlt.Server == types.DefaultUserServer:
				chat = src.RecipientAlt.ToNonAD()
			}
		}
		src.Chat = chat
	}
	if src.Sender.Server == types.HiddenUserServer {
		if pn := s.pnForLID(ctx, src.Sender); pn.Server != types.HiddenUserServer {
			src.Sender = pn
		} else if src.SenderAlt.Server == types.DefaultUserServer {
			src.Sender = src.SenderAlt.ToNonAD()
		}
	}
}

func formatPhone(user string) string {
	for _, r := range user {
		if !unicode.IsDigit(r) {
			return user
		}
	}
	if strings.HasPrefix(user, "91") && len(user) == 12 {
		return "+91 " + user[2:7] + " " + user[7:]
	}
	if strings.HasPrefix(user, "1") && len(user) == 11 {
		return "+1 " + user[1:4] + " " + user[4:7] + " " + user[7:]
	}
	return "+" + user
}

func isPlaceholderName(name, user string) bool {
	name = strings.TrimSpace(name)
	if name == "" || name == user || name == "Group Chat" {
		return true
	}
	for _, r := range name {
		if unicode.IsLetter(r) {
			return false
		}
	}
	return true
}

func (s *Server) contactName(ctx context.Context, jid types.JID) string {
	if jid.IsEmpty() {
		return ""
	}
	s.mu.RLock()
	client := s.client
	s.mu.RUnlock()
	if client == nil || client.Store == nil || client.Store.Contacts == nil {
		return formatPhone(jid.User)
	}
	candidates := []types.JID{jid.ToNonAD()}
	if client.Store.LIDs != nil {
		if jid.Server == types.HiddenUserServer {
			if pn, err := client.Store.LIDs.GetPNForLID(ctx, jid); err == nil && !pn.IsEmpty() {
				candidates = append(candidates, pn)
			}
		} else if lid, err := client.Store.LIDs.GetLIDForPN(ctx, jid); err == nil && !lid.IsEmpty() {
			candidates = append(candidates, lid)
		}
	}
	push, business := "", ""
	for _, c := range candidates {
		info, err := client.Store.Contacts.GetContact(ctx, c)
		if err != nil || !info.Found {
			continue
		}
		if info.FullName != "" {
			return info.FullName
		}
		if info.FirstName != "" {
			return info.FirstName
		}
		if business == "" {
			business = info.BusinessName
		}
		if push == "" {
			push = info.PushName
		}
	}
	switch {
	case business != "":
		return business
	case push != "" && !isPlaceholderName(push, jid.User):
		return "~ " + push
	}
	for _, c := range candidates {
		if c.Server == types.DefaultUserServer {
			return formatPhone(c.User)
		}
	}
	return formatPhone(jid.User)
}

func (s *Server) chatName(ctx context.Context, jid types.JID) string {
	if jid.Server == types.GroupServer {
		// The directory is the cheap answer: the joined-groups sync and the
		// group events keep it current, and a lookup here costs no IQ. Only
		// a group the directory has never named pays for a live query.
		if name := s.groupNameFromDirectory(jid.String()); name != "" {
			return name
		}
		s.mu.RLock()
		client := s.client
		s.mu.RUnlock()
		if client != nil {
			// The IQ is bounded: a slow WhatsApp must not stall `chats`,
			// which resolves a name for every unnamed row in one call.
			gctx, cancel := context.WithTimeout(ctx, 15*time.Second)
			g, err := client.GetGroupInfo(gctx, jid)
			cancel()
			if err == nil && g != nil && g.Name != "" {
				return g.Name
			}
		}
		return "Group: " + jid.User
	}
	return s.contactName(ctx, jid)
}

// groupNameFromDirectory reads the name the group directory already holds.
func (s *Server) groupNameFromDirectory(groupJID string) string {
	db, err := s.directoryDB()
	if err != nil {
		return ""
	}
	var name string
	if err := db.QueryRow(`SELECT COALESCE(name, '') FROM groups WHERE jid = ?`, groupJID).Scan(&name); err != nil {
		return ""
	}
	return name
}

func (s *Server) mentionsMe(msg *waE2E.Message) bool {
	if msg == nil {
		return false
	}
	s.mu.RLock()
	client := s.client
	s.mu.RUnlock()
	if client == nil || client.Store == nil || client.Store.ID == nil {
		return false
	}
	myJID := client.Store.ID.ToNonAD()
	myLID := client.Store.LID.ToNonAD()
	for _, m := range mentionedJIDs(msg) {
		j, err := types.ParseJID(m)
		if err != nil {
			continue
		}
		if j.ToNonAD() == myJID || (!myLID.IsEmpty() && j.ToNonAD() == myLID) {
			return true
		}
	}
	return false
}

func mentionedJIDs(msg *waE2E.Message) []string {
	if msg == nil {
		return nil
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil && ext.GetContextInfo() != nil {
		return ext.GetContextInfo().GetMentionedJID()
	}
	if img := msg.GetImageMessage(); img != nil && img.GetContextInfo() != nil {
		return img.GetContextInfo().GetMentionedJID()
	}
	if vid := msg.GetVideoMessage(); vid != nil && vid.GetContextInfo() != nil {
		return vid.GetContextInfo().GetMentionedJID()
	}
	return nil
}

func (s *Server) handleMessage(evt *events.Message) {
	if evt.Info.Chat.Server == types.BroadcastServer {
		return
	}
	ctx := context.Background()
	s.canonicalSource(ctx, &evt.Info.MessageSource)

	if r := evt.Message.GetReactionMessage(); r != nil {
		sender := ""
		if !evt.Info.IsFromMe {
			sender = s.pnForLID(ctx, evt.Info.Sender).ToNonAD().String()
		}
		s.mu.RLock()
		db := s.meta
		s.mu.RUnlock()
		if db != nil {
			tx, err := db.Begin()
			if err == nil {
				_ = s.setReaction(tx, r.GetKey().GetID(), sender, r.GetText(), evt.Info.Timestamp.Unix())
				_ = tx.Commit()
			}
		}
		s.emit(Event{
			Event: "reaction",
			Reaction: &ReactionEvent{
				Chat:       evt.Info.Chat.String(),
				ChatName:   s.chatName(ctx, evt.Info.Chat),
				MessageID:  r.GetKey().GetID(),
				Sender:     sender,
				SenderName: s.contactName(ctx, evt.Info.Sender),
				Emoji:      r.GetText(),
				FromMe:     evt.Info.IsFromMe,
			},
		})
		return
	}

	if pm := evt.Message.GetProtocolMessage(); pm != nil && pm.GetType() == waE2E.ProtocolMessage_REVOKE {
		if key := pm.GetKey(); key != nil {
			s.mu.RLock()
			db := s.meta
			s.mu.RUnlock()
			if db != nil {
				_, _ = db.Exec(`UPDATE messages SET revoked = 1 WHERE id = ?`, key.GetID())
			}
			chat := key.GetRemoteJID()
			if chat == "" {
				chat = evt.Info.Chat.String()
			}
			s.emit(Event{Event: "messages_deleted", Messages: &MessagesEvent{Chat: chat, IDs: []string{key.GetID()}, Mode: "everyone"}})
			s.emit(Event{Event: "chats"})
		}
		return
	}

	if id, text, ok := editOf(evt.Message); ok {
		s.mu.RLock()
		db := s.meta
		s.mu.RUnlock()
		if db != nil {
			_, _ = db.Exec(`UPDATE messages SET text = ?, edited = 1 WHERE id = ?`, text, id)
		}
		return
	}

	text, mediaType := extractMessageContent(evt.Message)
	if text == "" {
		return
	}
	if evt.IsViewOnce {
		text = "[VIEW ONCE]"
		mediaType = ""
	}

	chatJID := evt.Info.Chat.String()
	chatName := s.chatName(ctx, evt.Info.Chat)
	senderJID := evt.Info.Sender
	if evt.Info.IsFromMe {
		senderJID = types.JID{}
	}
	senderStr := ""
	senderName := "You"
	if !evt.Info.IsFromMe {
		senderStr = senderJID.ToNonAD().String()
		senderName = s.contactName(ctx, senderJID)
	}

	quotedID, quotedSender, quotedText := quoteOf(evt.Message)
	mentionedMe := !evt.Info.IsFromMe && s.mentionsMe(evt.Message)
	ts := evt.Info.Timestamp.Unix()

	m := storedMessage{
		id:           evt.Info.ID,
		chatID:       chatJID,
		contactID:    senderStr,
		contactName:  senderName,
		contactShort: senderName,
		timestamp:    ts,
		fromMe:       evt.Info.IsFromMe,
		forwarded:    isForwarded(evt.Message),
		text:         text,
		mediaType:    mediaType,
		quotedID:     quotedID,
		quotedSender: quotedSender,
		quotedText:   quotedText,
	}

	s.recordMessage(m, chatName, mentionedMe)
}

// recordMessage is the one place a message becomes durable and visible: the
// metadata store feeds `messages`/`chats`, and the event goes to every
// subscriber. The conversation row learns the last message and the unread
// count the same way for a received message and for one we sent.
func (s *Server) recordMessage(m storedMessage, chatName string, mentionedMe bool) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db != nil {
		tx, err := db.Begin()
		if err == nil {
			_ = s.upsertMessage(tx, m)
			var unread int
			var mentioned bool
			_ = tx.QueryRow(`SELECT COALESCE(unread, 0), COALESCE(mentioned, 0) FROM conversations WHERE jid = ?`, m.chatID).Scan(&unread, &mentioned)
			if m.fromMe {
				unread = 0
				mentioned = false
			} else {
				unread++
				mentioned = mentioned || mentionedMe
			}
			_ = s.upsertConversation(tx, Chat{
				Chat:      m.chatID,
				Name:      chatName,
				LastTime:  m.timestamp,
				Preview:   truncatePreview(m.text),
				Unread:    unread,
				Mentioned: mentioned,
			})
			_ = s.upsertGroup(tx, Group{
				JID:       m.chatID,
				Name:      chatName,
				UpdatedAt: m.timestamp,
			})
			if !m.fromMe && m.contactID != "" {
				_ = s.upsertContact(tx, Contact{
					ID:        m.contactID,
					Name:      m.contactName,
					UpdatedAt: m.timestamp,
				})
			}
			_ = tx.Commit()
		}
	}

	wire := m.toWire()
	wire.ChatName = chatName
	s.emit(Event{Event: "message", Message: &wire})
	if mentionedMe {
		s.emit(Event{Event: "mention", Message: &wire})
	}
}

type historyImportStats struct {
	Conversations int
	Messages      int
	Oldest        map[string]backfillAnchor
}

// processHistorySync imports one history payload and reports what it saw.
// Messages counts rows wa can represent locally; Oldest follows every
// parseable message, including unsupported ones, so backfill does not ask
// for the same unrenderable range forever.
func (s *Server) processHistorySync(data *waHistorySync.HistorySync) historyImportStats {
	s.mu.RLock()
	client := s.client
	db := s.meta
	s.mu.RUnlock()
	if client == nil || db == nil {
		return historyImportStats{Oldest: map[string]backfillAnchor{}}
	}
	ctx := context.Background()
	stats := historyImportStats{Oldest: make(map[string]backfillAnchor)}
	for _, conv := range data.GetConversations() {
		chatJID, err := types.ParseJID(conv.GetID())
		if err != nil {
			continue
		}
		chatJID = s.pnForLID(ctx, chatJID)
		if chatJID.Server != types.DefaultUserServer && chatJID.Server != types.GroupServer {
			continue
		}
		chatStr := chatJID.String()
		stats.Conversations++
		name := conv.GetName()
		if name == "" {
			name = conv.GetDisplayName()
		}
		if name == "" {
			name = s.chatName(ctx, chatJID)
		}
		lastTS := int64(conv.GetLastMsgTimestamp())
		if lastTS == 0 {
			lastTS = int64(conv.GetConversationTimestamp())
		}

		tx, err := db.Begin()
		if err != nil {
			continue
		}
		var latestPreview string
		for _, hm := range conv.GetMessages() {
			webMsg := hm.GetMessage()
			if webMsg == nil {
				continue
			}
			evt, err := client.ParseWebMessage(chatJID, webMsg)
			if err != nil {
				continue
			}
			s.canonicalSource(ctx, &evt.Info.MessageSource)
			if evt.Info.ID != "" && !evt.Info.Timestamp.IsZero() {
				previous, seen := stats.Oldest[chatStr]
				if !seen || evt.Info.Timestamp.Unix() < previous.Timestamp {
					stats.Oldest[chatStr] = backfillAnchor{
						ID:        string(evt.Info.ID),
						Timestamp: evt.Info.Timestamp.Unix(),
						FromMe:    evt.Info.IsFromMe,
					}
				}
			}
			if r := evt.Message.GetReactionMessage(); r != nil {
				sender := ""
				if !evt.Info.IsFromMe {
					sender = s.pnForLID(ctx, evt.Info.Sender).ToNonAD().String()
				}
				_ = s.setReaction(tx, r.GetKey().GetID(), sender, r.GetText(), evt.Info.Timestamp.Unix())
				continue
			}
			if id, text, ok := editOf(evt.Message); ok {
				_, _ = tx.Exec(`UPDATE messages SET text = ?, edited = 1 WHERE id = ?`, text, id)
				continue
			}
			text, mediaType := extractMessageContent(evt.Message)
			if text == "" {
				continue
			}
			senderStr := ""
			senderName := "You"
			if !evt.Info.IsFromMe {
				senderStr = evt.Info.Sender.ToNonAD().String()
				senderName = s.contactName(ctx, evt.Info.Sender)
				if strings.HasPrefix(senderName, "+") && evt.Info.PushName != "" {
					senderName = "~ " + evt.Info.PushName
				}
			}
			quotedID, quotedSender, quotedText := quoteOf(evt.Message)
			ts := evt.Info.Timestamp.Unix()
			if ts > lastTS {
				lastTS = ts
			}
			latestPreview = truncatePreview(text)
			_ = s.upsertMessage(tx, storedMessage{
				id:           evt.Info.ID,
				chatID:       chatStr,
				contactID:    senderStr,
				contactName:  senderName,
				contactShort: senderName,
				timestamp:    ts,
				fromMe:       evt.Info.IsFromMe,
				forwarded:    isForwarded(evt.Message),
				text:         text,
				mediaType:    mediaType,
				quotedID:     quotedID,
				quotedSender: quotedSender,
				quotedText:   quotedText,
			})
			stats.Messages++
		}
		var existingUnread int
		var existingPinned, existingArchived, existingMentioned bool
		_ = tx.QueryRow(`SELECT COALESCE(unread, 0), COALESCE(is_pinned, 0), COALESCE(is_archived, 0), COALESCE(mentioned, 0)
			FROM conversations WHERE jid = ?`, chatStr).Scan(&existingUnread, &existingPinned, &existingArchived, &existingMentioned)
		_ = s.upsertConversation(tx, Chat{
			Chat:      chatStr,
			Name:      name,
			LastTime:  lastTS,
			Preview:   latestPreview,
			Unread:    int(conv.GetUnreadCount()),
			Pinned:    conv.GetPinned() > 0,
			Archived:  conv.GetArchived(),
			Mentioned: conv.GetUnreadMentionCount() > 0,
		})
		_ = tx.Commit()
	}
	return stats
}

func editOf(msg *waE2E.Message) (id, text string, ok bool) {
	if msg == nil {
		return "", "", false
	}
	if pm := msg.GetProtocolMessage(); pm != nil && pm.GetType() == waE2E.ProtocolMessage_MESSAGE_EDIT {
		if key := pm.GetKey(); key != nil && pm.GetEditedMessage() != nil {
			t, _ := extractMessageContent(pm.GetEditedMessage())
			return key.GetID(), t, true
		}
	}
	return "", "", false
}

func quoteOf(msg *waE2E.Message) (id, sender, text string) {
	if msg == nil {
		return "", "", ""
	}
	var ctxInfo interface {
		GetStanzaID() string
		GetParticipant() string
		GetQuotedMessage() *waE2E.Message
	}
	switch {
	case msg.GetExtendedTextMessage() != nil:
		ctxInfo = msg.GetExtendedTextMessage().GetContextInfo()
	case msg.GetImageMessage() != nil:
		ctxInfo = msg.GetImageMessage().GetContextInfo()
	case msg.GetVideoMessage() != nil:
		ctxInfo = msg.GetVideoMessage().GetContextInfo()
	case msg.GetAudioMessage() != nil:
		ctxInfo = msg.GetAudioMessage().GetContextInfo()
	case msg.GetDocumentMessage() != nil:
		ctxInfo = msg.GetDocumentMessage().GetContextInfo()
	case msg.GetStickerMessage() != nil:
		ctxInfo = msg.GetStickerMessage().GetContextInfo()
	}
	if ctxInfo == nil {
		return "", "", ""
	}
	id = ctxInfo.GetStanzaID()
	if p := ctxInfo.GetParticipant(); p != "" {
		if j, err := types.ParseJID(p); err == nil {
			sender = j.ToNonAD().String()
		}
	}
	if qm := ctxInfo.GetQuotedMessage(); qm != nil {
		text, _ = extractMessageContent(qm)
	}
	return id, sender, text
}

func isForwarded(msg *waE2E.Message) bool {
	if msg == nil {
		return false
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil && ext.GetContextInfo() != nil {
		return ext.GetContextInfo().GetIsForwarded()
	}
	if img := msg.GetImageMessage(); img != nil && img.GetContextInfo() != nil {
		return img.GetContextInfo().GetIsForwarded()
	}
	if vid := msg.GetVideoMessage(); vid != nil && vid.GetContextInfo() != nil {
		return vid.GetContextInfo().GetIsForwarded()
	}
	return false
}

func mapLink(lat, long float64) string {
	return fmt.Sprintf("https://maps.google.com/?q=%.6f,%.6f", lat, long)
}

func pollOf(msg *waE2E.Message) *waE2E.PollCreationMessage {
	for _, p := range []*waE2E.PollCreationMessage{msg.GetPollCreationMessage(), msg.GetPollCreationMessageV2(),
		msg.GetPollCreationMessageV3(), msg.GetPollCreationMessageV5(), msg.GetPollCreationMessageV6()} {
		if p != nil {
			return p
		}
	}
	if v4 := msg.GetPollCreationMessageV4(); v4 != nil && v4.GetMessage() != nil {
		return pollOf(v4.GetMessage())
	}
	return nil
}

// extractMessageContent returns display text (with media tags) and media kind.
func extractMessageContent(msg *waE2E.Message) (text, mediaType string) {
	if msg == nil {
		return "", ""
	}
	if ext := msg.GetExtendedTextMessage(); ext != nil {
		return ext.GetText(), ""
	}
	if img := msg.GetImageMessage(); img != nil {
		if c := img.GetCaption(); c != "" {
			return "[IMAGE] " + c, "image"
		}
		return "[IMAGE]", "image"
	}
	if vid := msg.GetVideoMessage(); vid != nil {
		tag := "[VIDEO]"
		kind := "video"
		if vid.GetGifPlayback() {
			tag = "[GIF]"
			kind = "gif"
		}
		if c := vid.GetCaption(); c != "" {
			return tag + " " + c, kind
		}
		return tag, kind
	}
	if aud := msg.GetAudioMessage(); aud != nil {
		if aud.GetPTT() {
			if secs := aud.GetSeconds(); secs > 0 {
				return fmt.Sprintf("[VOICE NOTE] %ds", secs), "audio"
			}
			return "[VOICE NOTE]", "audio"
		}
		if secs := aud.GetSeconds(); secs > 0 {
			return fmt.Sprintf("[AUDIO] %ds", secs), "audio"
		}
		return "[AUDIO]", "audio"
	}
	if doc := msg.GetDocumentMessage(); doc != nil {
		name := doc.GetFileName()
		if name == "" {
			name = doc.GetTitle()
		}
		if name != "" {
			return "[DOCUMENT] " + name, "document"
		}
		return "[DOCUMENT]", "document"
	}
	if msg.GetStickerMessage() != nil {
		return "[STICKER]", "sticker"
	}
	if con := msg.GetContactMessage(); con != nil {
		if name := con.GetDisplayName(); name != "" {
			return "[CONTACT] " + name, ""
		}
		return "[CONTACT]", ""
	}
	if loc := msg.GetLocationMessage(); loc != nil {
		name := loc.GetName()
		if name == "" {
			name = loc.GetAddress()
		}
		link := mapLink(loc.GetDegreesLatitude(), loc.GetDegreesLongitude())
		if name != "" {
			return "[LOCATION] " + name + "\n" + link, ""
		}
		return "[LOCATION] " + link, ""
	}
	if live := msg.GetLiveLocationMessage(); live != nil {
		t := strings.TrimSpace("[LIVE LOCATION] " + live.GetCaption())
		return t + "\n" + mapLink(live.GetDegreesLatitude(), live.GetDegreesLongitude()), ""
	}
	if poll := pollOf(msg); poll != nil {
		var b strings.Builder
		b.WriteString("[POLL] " + poll.GetName())
		for _, o := range poll.GetOptions() {
			b.WriteString("\n○ " + o.GetOptionName())
		}
		if n := poll.GetSelectableOptionsCount(); n > 1 {
			fmt.Fprintf(&b, "\n(pick up to %d)", n)
		}
		return b.String(), ""
	}
	if ev := msg.GetEventMessage(); ev != nil {
		head := "[EVENT] " + ev.GetName()
		if ev.GetIsCanceled() {
			head += " (cancelled)"
		}
		var b strings.Builder
		b.WriteString(head)
		var when []string
		if st := ev.GetStartTime(); st > 0 {
			when = append(when, time.Unix(st, 0).Format("Mon 2 Jan 15:04"))
		}
		if loc := ev.GetLocation(); loc != nil && (loc.GetName() != "" || loc.GetAddress() != "") {
			when = append(when, strings.TrimSpace(loc.GetName()+" "+loc.GetAddress()))
		}
		if len(when) > 0 {
			b.WriteString("\n🗓 " + strings.Join(when, " · "))
		}
		if d := ev.GetDescription(); d != "" {
			b.WriteString("\n" + d)
		}
		if l := ev.GetJoinLink(); l != "" {
			b.WriteString("\n" + l)
		}
		return b.String(), ""
	}
	if cs := msg.GetContactsArrayMessage(); cs != nil {
		var names []string
		for _, c := range cs.GetContacts() {
			names = append(names, c.GetDisplayName())
		}
		return "[CONTACTS] " + strings.Join(names, ", "), ""
	}
	if t := msg.GetConversation(); t != "" {
		return t, ""
	}
	return "", ""
}

func truncatePreview(s string) string {
	const maxLen = 80
	r := []rune(s)
	if len(r) <= maxLen {
		return s
	}
	return string(r[:maxLen]) + "…"
}

// healthSetState updates the health state and the timestamp when it changed.
func (s *Server) healthSetState(state string) {
	s.mu.Lock()
	if s.healthStateName == state && !s.healthSince.IsZero() {
		s.mu.Unlock()
		return
	}
	s.healthStateName = state
	s.healthSince = s.healthNow()
	s.mu.Unlock()
}

// healthSetError records the last failure the sidecar saw.
//
// A permanent failure is remembered as such: it is the difference between a
// link that is retrying and a link that cannot work. It is cleared when the
// link comes back up, because a link that works is not a failure anymore.
func (s *Server) healthSetError(code, message string, permanent bool) {
	s.mu.Lock()
	s.healthLastError = &healthError{
		Message:   message,
		Code:      code,
		At:        s.healthNow().Unix(),
		Permanent: permanent,
	}
	s.healthPermanent = permanent
	s.mu.Unlock()
}
