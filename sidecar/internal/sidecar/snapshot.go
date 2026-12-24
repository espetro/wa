package sidecar

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// The snapshot: a portable bundle of the metadata store.
//
// The bundle is a directory with the meta DB and the directory tables as
// JSON. It is written by `wa snapshot export` and read by `wa snapshot
// import`, so a snapshot taken on one machine can be loaded on another.

// SnapshotBundle is the wire format of the snapshot directory.
type SnapshotBundle struct {
	// Conversations is the list of conversations.
	Conversations []Chat `json:"conversations"`
	// Messages is the list of messages.
	Messages []Message `json:"messages"`
	// Reactions is the list of reactions.
	Reactions []map[string]any `json:"reactions"`
	// Contacts is the list of contacts.
	Contacts []Contact `json:"contacts"`
	// Groups is the list of groups.
	Groups []Group `json:"groups"`
	// Participants is the list of group participants.
	Participants []Participant `json:"participants"`
	// Communities is the list of communities.
	Communities []Community `json:"communities"`
}

// snapshotExport writes the metadata store to a directory.
//
// The directory is created when it does not exist. The meta DB is copied
// verbatim, and the directory tables are written as JSON so a reader that
// has no SQLite can still use them.
func (s *Server) snapshotExport(p map[string]any) (any, error) {
	dir, _ := p["out"].(string)
	if dir == "" {
		return nil, fmt.Errorf(`snapshot.export needs "out"`)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create snapshot directory: %w", err)
	}
	bundle := SnapshotBundle{}
	var err error
	if bundle.Conversations, err = s.conversations(0); err != nil {
		return nil, err
	}
	if bundle.Messages, err = s.allMessages(); err != nil {
		return nil, err
	}
	if bundle.Reactions, err = s.allReactions(); err != nil {
		return nil, err
	}
	if bundle.Contacts, err = s.contacts(0); err != nil {
		return nil, err
	}
	if bundle.Groups, err = s.groups(0); err != nil {
		return nil, err
	}
	if bundle.Participants, err = s.allParticipants(); err != nil {
		return nil, err
	}
	if bundle.Communities, err = s.communities(0); err != nil {
		return nil, err
	}
	data, err := json.MarshalIndent(bundle, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(dir, "snapshot.json"), data, 0o600); err != nil {
		return nil, fmt.Errorf("write snapshot.json: %w", err)
	}
	// The meta DB itself is copied so a reader with SQLite can use it
	// without the JSON round-trip.
	if err := copyFile(filepath.Join(dir, "session_meta.db"), s.cfg.SessionDB+"_meta.db"); err != nil {
		return nil, fmt.Errorf("copy meta db: %w", err)
	}
	return map[string]any{"out": dir, "conversations": len(bundle.Conversations), "messages": len(bundle.Messages)}, nil
}

// snapshotImport reads a snapshot directory into the metadata store.
//
// The rows are upserted, never replaced: a snapshot imported twice does not
// lose anything the second time.
func (s *Server) snapshotImport(p map[string]any) (any, error) {
	dir, _ := p["dir"].(string)
	if dir == "" {
		return nil, fmt.Errorf(`snapshot.import needs "dir"`)
	}
	data, err := os.ReadFile(filepath.Join(dir, "snapshot.json"))
	if err != nil {
		return nil, fmt.Errorf("read snapshot.json: %w", err)
	}
	var bundle SnapshotBundle
	if err := json.Unmarshal(data, &bundle); err != nil {
		return nil, fmt.Errorf("parse snapshot.json: %w", err)
	}
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	for _, c := range bundle.Conversations {
		if err := s.upsertConversation(tx, c); err != nil {
			return nil, err
		}
	}
	for _, m := range bundle.Messages {
		if err := s.upsertMessage(tx, storedMessage{
			id:           m.ID,
			chatID:       m.Chat,
			contactID:    m.Sender,
			contactName:  m.SenderName,
			contactShort: m.SenderName,
			timestamp:    m.Time,
			fromMe:       m.FromMe,
			text:         m.Text,
			mediaType:    m.Media,
			quotedID:     m.ReplyTo,
		}); err != nil {
			return nil, err
		}
	}
	for _, c := range bundle.Contacts {
		if err := s.upsertContact(tx, c); err != nil {
			return nil, err
		}
	}
	for _, g := range bundle.Groups {
		if err := s.upsertGroup(tx, g); err != nil {
			return nil, err
		}
	}
	for _, p := range bundle.Participants {
		if err := s.upsertParticipant(tx, p); err != nil {
			return nil, err
		}
	}
	for _, c := range bundle.Communities {
		if err := s.upsertCommunity(tx, c); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{
		"dir":           dir,
		"conversations": len(bundle.Conversations),
		"messages":      len(bundle.Messages),
		"contacts":      len(bundle.Contacts),
		"groups":        len(bundle.Groups),
	}, nil
}

func copyFile(dst, src string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o600)
}

// allMessages reads every message in the store.
func (s *Server) allMessages() ([]Message, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT ` + msgColumns + ` FROM messages ORDER BY timestamp ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m.toWire())
	}
	return out, rows.Err()
}

// allReactions reads every reaction in the store.
func (s *Server) allReactions() ([]map[string]any, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT msg_id, sender, emoji, timestamp FROM reactions ORDER BY timestamp ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var msgID, sender, emoji string
		var ts int64
		if err := rows.Scan(&msgID, &sender, &emoji, &ts); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{"msg_id": msgID, "sender": sender, "emoji": emoji, "timestamp": ts})
	}
	return out, rows.Err()
}

// allParticipants reads every participant in the store.
func (s *Server) allParticipants() ([]Participant, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT group_jid, contact_id, COALESCE(role, ''), COALESCE(added_at, 0)
		FROM participants ORDER BY group_jid, contact_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Participant{}
	for rows.Next() {
		var p Participant
		if err := rows.Scan(&p.GroupJID, &p.ContactID, &p.Role, &p.AddedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
