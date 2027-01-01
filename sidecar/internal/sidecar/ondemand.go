package sidecar

import (
	"context"
	"errors"
	"fmt"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

const (
	defaultRecentChats    = 10
	defaultRecentMessages = 10
	maxRecentChats        = 50
	maxRecentMessages     = 50
	defaultBackfillCount  = 50
	maxBackfillCount      = 100
	recentAnswerTimeout   = 12 * time.Second
	backfillAnswerTimeout = 15 * time.Second
	recentCooldown        = time.Hour
	recentMinInterval     = 20 * time.Second
)

type backfillAnchor struct {
	ID        string `json:"id"`
	Timestamp int64  `json:"timestamp"`
	FromMe    bool   `json:"from_me"`
}

type historyRequest struct {
	ID    string
	Kind  string
	Chat  string
	Count int
	Done  chan historyAnswer
}

type historyAnswer struct {
	State         string
	RequestID     string
	Conversations int
	Messages      int
	HasMore       bool
}

func (s *Server) refreshRecent(p map[string]any) (any, error) {
	if s.cfg.Offline {
		return nil, errors.New("offline: refresh is disabled")
	}
	chats := intParam(p, "chats")
	if chats <= 0 {
		chats = defaultRecentChats
	}
	perChat := intParam(p, "messages_per_chat")
	if perChat <= 0 {
		perChat = defaultRecentMessages
	}
	if chats > maxRecentChats {
		chats = maxRecentChats
	}
	if perChat > maxRecentMessages {
		perChat = maxRecentMessages
	}
	wait := true
	if v, ok := p["wait"].(bool); ok {
		wait = v
	}

	now := s.cfg.Now()
	s.historyMu.Lock()
	if s.recentBlocked.After(now) {
		blocked := s.recentBlocked
		s.historyMu.Unlock()
		return map[string]any{"state": "cooldown", "retry_at": blocked.Unix()}, nil
	}
	if s.recentRequest != nil {
		request := s.recentRequest
		s.historyMu.Unlock()
		return map[string]any{"state": "in_flight", "request_id": request.ID, "chats": chats, "messages_per_chat": perChat}, nil
	}
	if !s.recentLastAt.IsZero() && now.Sub(s.recentLastAt) < recentMinInterval {
		last := s.recentLastAt
		s.historyMu.Unlock()
		return map[string]any{"state": "cooldown", "retry_at": last.Add(recentMinInterval).Unix()}, nil
	}
	s.historyMu.Unlock()

	message := &waE2E.Message{
		ProtocolMessage: &waE2E.ProtocolMessage{
			Type: waE2E.ProtocolMessage_PEER_DATA_OPERATION_REQUEST_MESSAGE.Enum(),
			PeerDataOperationRequestMessage: &waE2E.PeerDataOperationRequestMessage{
				PeerDataOperationRequestType: waE2E.PeerDataOperationRequestType_RECENT_CONVERSATIONS_ON_DEMAND_REQUEST.Enum(),
				RecentConversationsOnDemandRequest: &waE2E.PeerDataOperationRequestMessage_RecentConversationsOnDemandRequest{
					ConversationCount:       proto.Uint32(uint32(chats)),
					MessagesPerConversation: proto.Uint32(uint32(perChat)),
				},
			},
		},
	}
	answer, err := s.sendHistoryRequest("recent", "", message, chats, wait, recentAnswerTimeout)
	if err != nil {
		return nil, err
	}
	if answer.State == "requested" {
		return map[string]any{
			"state":             answer.State,
			"request_id":        answer.RequestID,
			"chats":             chats,
			"messages_per_chat": perChat,
			"hint":              "the phone answers asynchronously; call refresh again later or subscribe for chats events",
		}, nil
	}
	return s.historyResult(answer, map[string]any{"chats": chats, "messages_per_chat": perChat})
}

func (s *Server) backfillChat(p map[string]any) (any, error) {
	chatStr, _ := p["chat"].(string)
	if chatStr == "" {
		return nil, errors.New(`backfill needs "chat"`)
	}
	chatJID, err := types.ParseJID(chatStr)
	if err != nil {
		return nil, err
	}
	count := intParam(p, "count")
	if count <= 0 {
		count = defaultBackfillCount
	}
	if count > maxBackfillCount {
		count = maxBackfillCount
	}
	wait := true
	if v, ok := p["wait"].(bool); ok {
		wait = v
	}
	if s.cfg.Offline {
		return nil, errors.New("offline: backfill is disabled")
	}
	client, err := s.connectedClient()
	if err != nil {
		return nil, err
	}

	anchor, ok := s.backfillAnchor(chatJID)
	if !ok {
		stored, found, err := s.oldestStoredMessage(chatStr)
		if err != nil {
			return nil, err
		}
		if !found {
			return nil, fmt.Errorf("no stored message in %s to backfill from", chatStr)
		}
		anchor = backfillAnchor{ID: stored.id, Timestamp: stored.timestamp, FromMe: stored.fromMe}
	}

	s.historyMu.Lock()
	if existing := s.backfillRequests[chatStr]; existing != nil {
		request := existing
		s.historyMu.Unlock()
		return map[string]any{"state": "in_flight", "request_id": request.ID, "chat": chatStr, "count": count}, nil
	}
	s.historyMu.Unlock()

	message := client.BuildHistorySyncRequest(&types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:     chatJID,
			IsFromMe: anchor.FromMe,
		},
		ID:        types.MessageID(anchor.ID),
		Timestamp: time.Unix(anchor.Timestamp, 0),
	}, count)
	answer, err := s.sendHistoryRequest("backfill", chatStr, message, count, wait, backfillAnswerTimeout)
	if err != nil {
		return nil, err
	}
	if answer.State == "requested" {
		return map[string]any{
			"state":      answer.State,
			"request_id": answer.RequestID,
			"chat":       chatStr,
			"count":      count,
			"hint":       "the phone answers asynchronously; call backfill again later",
		}, nil
	}
	return s.historyResult(answer, map[string]any{"chat": chatStr, "count": count})
}

func (s *Server) backfillAnchor(chatJID types.JID) (backfillAnchor, bool) {
	s.historyMu.Lock()
	defer s.historyMu.Unlock()
	if anchor, ok := s.backfillAnchors[chatJID.String()]; ok {
		return anchor, true
	}
	anchor, ok := s.backfillAnchors[chatJID.ToNonAD().String()]
	return anchor, ok
}

func (s *Server) sendHistoryRequest(kind, chat string, message *waE2E.Message, count int, wait bool, timeout time.Duration) (historyAnswer, error) {
	client, err := s.connectedClient()
	if err != nil {
		return historyAnswer{}, err
	}
	ownID := client.Store.GetJID()
	if ownID.IsEmpty() {
		return historyAnswer{}, errors.New("not logged in to WhatsApp")
	}
	req := &historyRequest{
		ID:    string(client.GenerateMessageID()),
		Kind:  kind,
		Chat:  chat,
		Count: count,
		Done:  make(chan historyAnswer, 1),
	}
	s.historyMu.Lock()
	if kind == "recent" {
		if s.recentRequest != nil {
			existing := s.recentRequest
			s.historyMu.Unlock()
			return historyAnswer{State: "in_flight", RequestID: existing.ID}, nil
		}
		s.recentRequest = req
	} else {
		if existing := s.backfillRequests[chat]; existing != nil {
			s.historyMu.Unlock()
			return historyAnswer{State: "in_flight", RequestID: existing.ID}, nil
		}
		s.backfillRequests[chat] = req
	}
	s.historyMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	_, sendErr := client.SendMessage(ctx, ownID, message, whatsmeow.SendRequestExtra{Peer: true, ID: types.MessageID(req.ID)})
	cancel()
	if sendErr != nil {
		s.clearHistoryRequest(req)
		return historyAnswer{}, sendErr
	}
	if kind == "recent" {
		s.historyMu.Lock()
		s.recentLastAt = s.cfg.Now()
		s.historyMu.Unlock()
	}
	if !wait {
		return historyAnswer{State: "requested", RequestID: req.ID}, nil
	}

	select {
	case answer := <-req.Done:
		return answer, nil
	case <-time.After(timeout):
		s.clearHistoryRequest(req)
		if kind == "recent" {
			s.noteRecentFailure()
		}
		return historyAnswer{State: "timeout", RequestID: req.ID}, nil
	case <-s.Done():
		s.clearHistoryRequest(req)
		return historyAnswer{State: "offline", RequestID: req.ID}, nil
	}
}

func (s *Server) clearHistoryRequest(req *historyRequest) {
	s.historyMu.Lock()
	if req.Kind == "recent" {
		if s.recentRequest == req {
			s.recentRequest = nil
		}
	} else if s.backfillRequests[req.Chat] == req {
		delete(s.backfillRequests, req.Chat)
	}
	s.historyMu.Unlock()
}

func (s *Server) completeHistoryRequest(evt *events.HistorySync, stats historyImportStats) {
	if evt == nil || evt.Data == nil {
		return
	}
	requestID := ""
	if evt.Notification != nil {
		requestID = evt.Notification.GetPeerDataRequestSessionID()
	}
	kind := "backfill"
	if evt.Data.GetSyncType() == waHistorySync.HistorySync_RECENT_CONVERSATIONS_ON_DEMAND {
		kind = "recent"
	}

	s.historyMu.Lock()
	var req *historyRequest
	if kind == "recent" {
		if s.recentRequest != nil && (requestID == "" || requestID == s.recentRequest.ID) {
			req = s.recentRequest
		}
	} else {
		// The chat JID in the response is the canonical form wa uses for the
		// request. If WhatsApp omits the session id, only accept it while one
		// backfill is in flight so another chat's response cannot answer it.
		if requestID != "" {
			for _, candidate := range s.backfillRequests {
				if candidate.ID == requestID {
					req = candidate
					break
				}
			}
		} else if len(s.backfillRequests) == 1 {
			for _, candidate := range s.backfillRequests {
				req = candidate
				break
			}
		}
	}
	if req == nil {
		s.historyMu.Unlock()
		return
	}
	if kind == "recent" {
		s.recentRequest = nil
	} else {
		delete(s.backfillRequests, req.Chat)
	}

	answer := historyAnswer{
		State:         "answered",
		RequestID:     req.ID,
		Conversations: stats.Conversations,
		Messages:      stats.Messages,
		HasMore:       historyHasMore(evt.Data),
	}
	for chat, anchor := range stats.Oldest {
		canonical := chat
		if jid, err := types.ParseJID(chat); err == nil {
			canonical = jid.ToNonAD().String()
		}
		s.backfillAnchors[canonical] = anchor
	}
	if kind == "recent" {
		s.recentFailures = 0
		s.recentBlocked = time.Time{}
	}
	s.historyMu.Unlock()

	select {
	case req.Done <- answer:
	default:
	}
}

func historyHasMore(data *waHistorySync.HistorySync) bool {
	for _, conv := range data.GetConversations() {
		switch conv.GetEndOfHistoryTransferType() {
		case waHistorySync.Conversation_COMPLETE_AND_NO_MORE_MESSAGE_REMAIN_ON_PRIMARY:
			// One finished chat does not finish a multi-chat recent refresh.
			continue
		case waHistorySync.Conversation_COMPLETE_BUT_MORE_MESSAGES_REMAIN_ON_PRIMARY,
			waHistorySync.Conversation_COMPLETE_ON_DEMAND_SYNC_BUT_MORE_MSG_REMAIN_ON_PRIMARY,
			waHistorySync.Conversation_COMPLETE_ON_DEMAND_SYNC_WITH_MORE_MSG_ON_PRIMARY_BUT_NO_ACCESS:
			return true
		}
	}
	// Most on-demand replies do not set the optional marker. Treat an absent
	// marker as "there may be more"; the next anchor request is the only way
	// to learn the truth, and an empty answer advances nothing.
	return true
}

func (s *Server) noteRecentFailure() {
	now := s.cfg.Now()
	s.historyMu.Lock()
	s.recentFailures++
	if s.recentFailures >= 3 {
		s.recentBlocked = now.Add(recentCooldown)
	}
	s.historyMu.Unlock()
}

func (s *Server) historyResult(answer historyAnswer, extra map[string]any) (any, error) {
	out := map[string]any{
		"state":         answer.State,
		"request_id":    answer.RequestID,
		"conversations": answer.Conversations,
		"messages":      answer.Messages,
		"has_more":      answer.HasMore,
		"hint":          "history arrived through the normal on-demand path; read chats/messages for content",
	}
	for key, value := range extra {
		out[key] = value
	}
	return out, nil
}
