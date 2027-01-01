package sidecar

import (
	"context"
	"testing"

	"go.mau.fi/whatsmeow/appstate"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

func openTestServer(t *testing.T) *Server {
	t.Helper()
	dir := shortTempDir(t)
	srv := New(Config{
		AddrFile:  dir + "/sidecar.addr",
		SessionDB: dir + "/session.db",
	})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(srv.Close)
	return srv
}

func seedMessage(t *testing.T, srv *Server, m storedMessage) {
	t.Helper()
	tx, err := srv.meta.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.upsertConversation(tx, Chat{
		Chat: m.chatID, Name: "Chat", LastTime: m.timestamp, Preview: m.text,
	}); err != nil {
		t.Fatal(err)
	}
	if err := srv.upsertMessage(tx, m); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func TestMessageDeletionStorageAndWire(t *testing.T) {
	srv := openTestServer(t)
	chat := "15550000001@s.whatsapp.net"
	seedMessage(t, srv, storedMessage{
		id: "m1", chatID: chat, contactID: chat, contactName: "Ana", contactShort: "Ana",
		timestamp: 1700000000, fromMe: false, text: "first",
	})
	seedMessage(t, srv, storedMessage{
		id: "m2", chatID: chat, contactName: "You", contactShort: "You",
		timestamp: 1700000100, fromMe: true, text: "second",
	})

	if err := srv.markMessagesRevoked(chat, []string{"m2"}); err != nil {
		t.Fatal(err)
	}
	msgs, err := srv.messagesOf(chat, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 || !msgs[1].Revoked {
		t.Fatalf("unexpected revoked wire messages: %+v", msgs)
	}
	chats, err := srv.conversations(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(chats) != 1 || chats[0].Preview != "message deleted" {
		t.Fatalf("unexpected preview after revoke: %+v", chats)
	}

	if err := srv.deleteMessagesForMe(chat, []string{"m1"}); err != nil {
		t.Fatal(err)
	}
	msgs, err = srv.messagesOf(chat, 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || msgs[0].ID != "m2" || !msgs[0].Revoked {
		t.Fatalf("unexpected messages after delete-for-me: %+v", msgs)
	}
	chats, err = srv.conversations(10)
	if err != nil {
		t.Fatal(err)
	}
	if chats[0].Preview != "message deleted" {
		t.Fatalf("preview should remain the tombstone: %+v", chats)
	}
}

func TestDeleteForMePatchShape(t *testing.T) {
	chatJID := types.NewJID("120363@g.us", types.GroupServer)
	m := storedMessage{
		chatID:    chatJID.String(),
		contactID: "15550000002@s.whatsapp.net",
		timestamp: 1700000000,
	}
	patch := deleteForMePatch(chatJID, m, "m1")
	if patch.Type != appstate.WAPatchRegularHigh {
		t.Fatalf("wrong patch type: %s", patch.Type)
	}
	if len(patch.Mutations) != 1 {
		t.Fatalf("expected one mutation: %+v", patch.Mutations)
	}
	mutation := patch.Mutations[0]
	wantIndex := []string{"deleteMessageForMe", chatJID.String(), "m1", "0", "15550000002@s.whatsapp.net"}
	if len(mutation.Index) != len(wantIndex) {
		t.Fatalf("index length: got %v want %v", mutation.Index, wantIndex)
	}
	for i := range wantIndex {
		if mutation.Index[i] != wantIndex[i] {
			t.Fatalf("index[%d] = %q, want %q", i, mutation.Index[i], wantIndex[i])
		}
	}
	if mutation.Version != 3 {
		t.Fatalf("mutation version = %d", mutation.Version)
	}
	action := mutation.Value.GetDeleteMessageForMeAction()
	if action == nil || !action.GetDeleteMedia() || action.GetMessageTimestamp() != 1700000000 {
		t.Fatalf("unexpected action: %+v", action)
	}
}

func TestCompleteHistoryRequestMatchesRecentAndBackfill(t *testing.T) {
	srv := openTestServer(t)
	recent := &historyRequest{ID: "recent-1", Kind: "recent", Done: make(chan historyAnswer, 1)}
	backfill := &historyRequest{ID: "backfill-1", Kind: "backfill", Chat: "15550000001@s.whatsapp.net", Done: make(chan historyAnswer, 1)}
	srv.recentRequest = recent
	srv.backfillRequests[backfill.Chat] = backfill
	stats := historyImportStats{Conversations: 2, Messages: 3, Oldest: map[string]backfillAnchor{}}

	srv.completeHistoryRequest(&events.HistorySync{
		Data:         &waHistorySync.HistorySync{SyncType: waHistorySync.HistorySync_RECENT_CONVERSATIONS_ON_DEMAND.Enum()},
		Notification: &waE2E.HistorySyncNotification{PeerDataRequestSessionID: proto.String("recent-1")},
	}, stats)
	if srv.recentRequest != nil {
		t.Fatal("recent request was not completed")
	}
	select {
	case answer := <-recent.Done:
		if answer.State != "answered" || answer.Conversations != 2 || answer.Messages != 3 {
			t.Fatalf("unexpected recent answer: %+v", answer)
		}
	default:
		t.Fatal("recent waiter did not receive an answer")
	}

	srv.completeHistoryRequest(&events.HistorySync{
		Data:         &waHistorySync.HistorySync{SyncType: waHistorySync.HistorySync_ON_DEMAND.Enum()},
		Notification: &waE2E.HistorySyncNotification{PeerDataRequestSessionID: proto.String("backfill-1")},
	}, stats)
	if len(srv.backfillRequests) != 0 {
		t.Fatal("backfill request was not completed")
	}
	select {
	case answer := <-backfill.Done:
		if answer.State != "answered" || answer.RequestID != "backfill-1" {
			t.Fatalf("unexpected backfill answer: %+v", answer)
		}
	default:
		t.Fatal("backfill waiter did not receive an answer")
	}
}

func TestRefreshAndBackfillOfflineRefuse(t *testing.T) {
	dir := shortTempDir(t)
	srv := New(Config{
		AddrFile:  dir + "/sidecar.addr",
		SessionDB: dir + "/session.db",
		Offline:   true,
	})
	if err := srv.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	if _, err := srv.refreshRecent(map[string]any{}); err == nil {
		t.Fatal("refresh should refuse in offline mode")
	}
	if _, err := srv.backfillChat(map[string]any{"chat": "15550000001@s.whatsapp.net"}); err == nil {
		t.Fatal("backfill should refuse in offline mode")
	}
}
