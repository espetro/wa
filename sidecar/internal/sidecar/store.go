package sidecar

import (
	"database/sql"
	"fmt"
	"strings"
)

// The metadata DB mirrors whatsapp-tui's table and column names verbatim
// (chat_id, contact_id, last_msg_time, from_me, ...) so a store written by
// either implementation stays readable by the other.
//
// The whatsmeow session.db (device keys, identity, contacts, appstate) lives
// in its own file; this DB holds only the message and chat metadata the hub
// reads back.

const metaSchema = `
CREATE TABLE IF NOT EXISTS conversations (
	jid TEXT PRIMARY KEY,
	name TEXT,
	last_msg_time INTEGER,
	preview TEXT,
	unread INTEGER,
	is_pinned BOOLEAN DEFAULT 0,
	is_archived BOOLEAN DEFAULT 0,
	muted_until INTEGER DEFAULT 0,
	mentioned BOOLEAN DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
	id TEXT PRIMARY KEY,
	chat_id TEXT,
	contact_id TEXT,
	contact_name TEXT,
	contact_short TEXT,
	timestamp INTEGER,
	from_me BOOLEAN,
	forwarded BOOLEAN,
	text TEXT,
	media_type TEXT DEFAULT '',
	quoted_id TEXT DEFAULT '',
	quoted_sender TEXT DEFAULT '',
	quoted_text TEXT DEFAULT '',
	status INTEGER DEFAULT 0,
	edited BOOLEAN DEFAULT 0,
	revoked BOOLEAN DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(timestamp);
CREATE TABLE IF NOT EXISTS reactions (
	msg_id TEXT,
	sender TEXT,
	emoji TEXT,
	timestamp INTEGER,
	PRIMARY KEY (msg_id, sender)
);
`

// The directory tables: who exists, and who is in which group.
//
// The group metadata lives in the whatsmeow app state, not in a table, so
// the sidecar writes what it learns about a group here: the group itself,
// the people in it, and the community a group belongs to. A store written by
// either implementation stays readable by the other, so the names follow
// whatsapp-tui's convention (jid, contact_id, ...) rather than ours.
const directorySchema = `
CREATE TABLE IF NOT EXISTS contacts (
	id TEXT PRIMARY KEY,
	name TEXT DEFAULT '',
	short_name TEXT DEFAULT '',
	phone TEXT DEFAULT '',
	profile TEXT DEFAULT '',
	status TEXT DEFAULT '',
	status_expires INTEGER DEFAULT 0,
	avatar TEXT DEFAULT '',
	is_my_contact BOOLEAN DEFAULT 0,
	is_blocked BOOLEAN DEFAULT 0,
	updated_at INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts(name);
CREATE TABLE IF NOT EXISTS groups (
	jid TEXT PRIMARY KEY,
	name TEXT DEFAULT '',
	topic TEXT DEFAULT '',
	owner TEXT DEFAULT '',
	created_at INTEGER DEFAULT 0,
	updated_at INTEGER DEFAULT 0,
	participant_count INTEGER DEFAULT 0,
	community_jid TEXT DEFAULT '',
	is_community BOOLEAN DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_groups_name ON groups(name);
CREATE TABLE IF NOT EXISTS participants (
	group_jid TEXT,
	contact_id TEXT,
	role TEXT DEFAULT '',
	added_at INTEGER DEFAULT 0,
	PRIMARY KEY (group_jid, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_participants_contact ON participants(contact_id);
CREATE TABLE IF NOT EXISTS communities (
	jid TEXT PRIMARY KEY,
	name TEXT DEFAULT '',
	owner TEXT DEFAULT '',
	created_at INTEGER DEFAULT 0,
	group_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS community_members (
	community_jid TEXT,
	group_jid TEXT,
	PRIMARY KEY (community_jid, group_jid)
);
`

// initDirectorySchema creates the directory tables.
//
// It is separate from the message schema so an older store, which has the
// message tables but not these, gains them on the next start instead of
// failing to open.
func initDirectorySchema(db *sql.DB) error {
	if _, err := db.Exec(directorySchema); err != nil {
		return fmt.Errorf("init directory schema: %w", err)
	}
	return nil
}

func initMetaSchema(db *sql.DB) error {
	if _, err := db.Exec(metaSchema); err != nil {
		return fmt.Errorf("init metadata schema: %w", err)
	}
	return nil
}

// Chat is one conversation row in the wire format.
type Chat struct {
	Chat      string `json:"chat"`
	Name      string `json:"name"`
	Group     bool   `json:"group"`
	Unread    int    `json:"unread"`
	Mentioned bool   `json:"mentioned"`
	Pinned    bool   `json:"pinned"`
	Archived  bool   `json:"archived"`
	LastTime  int64  `json:"last_time"`
	Preview   string `json:"preview"`
	// CommunityJID is the community this group belongs to, when it is in one.
	// It is empty for a 1:1 chat and for a group outside any community.
	CommunityJID string `json:"community_jid,omitempty"`
}

// Message is one message row in the wire format.
type Message struct {
	ID         string `json:"id"`
	Chat       string `json:"chat"`
	ChatName   string `json:"chat_name"`
	Sender     string `json:"sender"`
	SenderName string `json:"sender_name"`
	FromMe     bool   `json:"from_me"`
	Time       int64  `json:"time"`
	Text       string `json:"text"`
	Media      string `json:"media,omitempty"`
	ReplyTo    string `json:"reply_to,omitempty"`
	Revoked    bool   `json:"revoked"`
}

// storedMessage is a message row plus the contact fields.
type storedMessage struct {
	id           string
	chatID       string
	contactID    string
	contactName  string
	contactShort string
	timestamp    int64
	fromMe       bool
	forwarded    bool
	text         string
	mediaType    string
	quotedID     string
	quotedSender string
	quotedText   string
	revoked      bool
}

const msgColumns = "id, chat_id, contact_id, contact_name, contact_short, timestamp, from_me, forwarded, text, " +
	"COALESCE(media_type, ''), COALESCE(quoted_id, ''), COALESCE(quoted_sender, ''), COALESCE(quoted_text, ''), COALESCE(revoked, 0)"

func scanMessage(rows *sql.Rows) (storedMessage, error) {
	var m storedMessage
	err := rows.Scan(&m.id, &m.chatID, &m.contactID, &m.contactName, &m.contactShort,
		&m.timestamp, &m.fromMe, &m.forwarded, &m.text, &m.mediaType, &m.quotedID, &m.quotedSender, &m.quotedText, &m.revoked)
	return m, err
}

func (s *Server) upsertConversation(tx *sql.Tx, chat Chat) error {
	_, err := tx.Exec(`INSERT INTO conversations (jid, name, last_msg_time, preview, unread, is_pinned, is_archived, mentioned)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(jid) DO UPDATE SET
			name = CASE WHEN excluded.name != '' THEN excluded.name ELSE conversations.name END,
			last_msg_time = MAX(COALESCE(conversations.last_msg_time, 0), excluded.last_msg_time),
			preview = CASE WHEN excluded.preview != '' THEN excluded.preview ELSE conversations.preview END,
			unread = excluded.unread,
			is_pinned = excluded.is_pinned,
			is_archived = excluded.is_archived,
			mentioned = excluded.mentioned`,
		chat.Chat, chat.Name, chat.LastTime, chat.Preview, chat.Unread, chat.Pinned, chat.Archived, chat.Mentioned)
	return err
}

func (s *Server) upsertMessage(tx *sql.Tx, m storedMessage) error {
	_, err := tx.Exec(`INSERT INTO messages
		(id, chat_id, contact_id, contact_name, contact_short, timestamp, from_me, forwarded, text, media_type, quoted_id, quoted_sender, quoted_text)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			text = CASE WHEN excluded.text != '' THEN excluded.text ELSE messages.text END,
			media_type = CASE WHEN excluded.media_type != '' THEN excluded.media_type ELSE messages.media_type END,
			quoted_id = CASE WHEN excluded.quoted_id != '' THEN excluded.quoted_id ELSE messages.quoted_id END,
			quoted_text = CASE WHEN excluded.quoted_text != '' THEN excluded.quoted_text ELSE messages.quoted_text END`,
		m.id, m.chatID, m.contactID, m.contactName, m.contactShort, m.timestamp, m.fromMe, m.forwarded,
		m.text, m.mediaType, m.quotedID, m.quotedSender, m.quotedText)
	return err
}

func (s *Server) setReaction(tx *sql.Tx, msgID, sender, emoji string, ts int64) error {
	_, err := tx.Exec(`INSERT INTO reactions (msg_id, sender, emoji, timestamp) VALUES (?, ?, ?, ?)
		ON CONFLICT(msg_id, sender) DO UPDATE SET emoji = excluded.emoji, timestamp = excluded.timestamp`,
		msgID, sender, emoji, ts)
	return err
}

func (s *Server) conversations(limit int) ([]Chat, error) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return nil, fmt.Errorf("metadata store not open")
	}
	// The directory is the fresher source of a name: a group's name comes
	// from the joined-groups sync, which the conversation row only learns
	// when a message happens to carry it. A stale fallback like
	// "Group: <jid>" must not hide the real name the directory already has.
	rows, err := db.Query(`SELECT c.jid,
		CASE WHEN c.jid LIKE '%@g.us'
			THEN COALESCE(NULLIF(g.name, ''), c.name)
			ELSE COALESCE(c.name, '') END,
		COALESCE(c.last_msg_time, 0), COALESCE(c.preview, ''),
		COALESCE(c.unread, 0), COALESCE(c.is_pinned, 0), COALESCE(c.is_archived, 0), COALESCE(c.mentioned, 0),
		COALESCE(g.community_jid, '')
		FROM conversations c LEFT JOIN groups g ON g.jid = c.jid
		ORDER BY c.is_pinned DESC, c.last_msg_time DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Chat{}
	for rows.Next() {
		var c Chat
		var pinned, archived, mentioned int
		if err := rows.Scan(&c.Chat, &c.Name, &c.LastTime, &c.Preview, &c.Unread, &pinned, &archived, &mentioned, &c.CommunityJID); err != nil {
			return nil, err
		}
		c.Pinned = pinned != 0
		c.Archived = archived != 0
		c.Mentioned = mentioned != 0
		c.Group = strings.HasSuffix(c.Chat, "@g.us")
		out = append(out, c)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, rows.Err()
}

func (s *Server) messagesOf(chat string, limit int, before int64) ([]Message, error) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return nil, fmt.Errorf("metadata store not open")
	}
	if before <= 0 {
		before = 1 << 62
	}
	rows, err := db.Query(`SELECT `+msgColumns+` FROM (
			SELECT * FROM messages WHERE chat_id = ? AND timestamp < ?
			ORDER BY timestamp DESC LIMIT ?
		) ORDER BY timestamp ASC`, chat, before, limit)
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

func (s *Server) searchMessages(query, chat string, limit int) ([]Message, error) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return nil, fmt.Errorf("metadata store not open")
	}
	if limit <= 0 {
		limit = 50
	}
	// Every word must appear (prefix match), like whatsapp-tui's FTS query.
	words := strings.Fields(query)
	if len(words) == 0 {
		return nil, nil
	}
	var where []string
	var args []any
	for _, w := range words {
		where = append(where, "lower(text) LIKE ? ESCAPE '\\'")
		args = append(args, "%"+escapeLike(strings.ToLower(w))+"%")
	}
	q := `SELECT ` + msgColumns + ` FROM messages WHERE ` + strings.Join(where, " AND ")
	if chat != "" {
		q += " AND chat_id = ?"
		args = append(args, chat)
	}
	q += " ORDER BY timestamp DESC LIMIT ?"
	args = append(args, limit)
	rows, err := db.Query(q, args...)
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

// storedMessageByID reads one message row. It is the local knowledge the
// write paths need: sender and age for a deletion, text and sender for a
// reply's quoted-message metadata.
func (s *Server) storedMessageByID(id string) (storedMessage, bool, error) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return storedMessage{}, false, fmt.Errorf("metadata store not open")
	}
	rows, err := db.Query(`SELECT `+msgColumns+` FROM messages WHERE id = ?`, id)
	if err != nil {
		return storedMessage{}, false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return storedMessage{}, false, rows.Err()
	}
	m, err := scanMessage(rows)
	return m, err == nil, err
}

// oldestStoredMessage reads the local backfill anchor for one chat.
func (s *Server) oldestStoredMessage(chat string) (storedMessage, bool, error) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return storedMessage{}, false, fmt.Errorf("metadata store not open")
	}
	rows, err := db.Query(`SELECT `+msgColumns+` FROM messages WHERE chat_id = ? ORDER BY timestamp ASC LIMIT 1`, chat)
	if err != nil {
		return storedMessage{}, false, err
	}
	defer rows.Close()
	if !rows.Next() {
		return storedMessage{}, false, rows.Err()
	}
	m, err := scanMessage(rows)
	return m, err == nil, err
}

// markMessagesRevoked marks local rows as deleted for everyone. The rows stay
// visible as tombstones; their original text remains in the store, as it does
// in WhatsApp's own model, but clients render only the revoked state.
func (s *Server) markMessagesRevoked(chat string, ids []string) error {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return fmt.Errorf("metadata store not open")
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := tx.Exec(`UPDATE messages SET revoked = 1 WHERE chat_id = ? AND id = ?`, chat, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if err := refreshConversationPreviewTx(tx, chat); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// deleteMessagesForMe removes local rows after WhatsApp accepted the
// delete-for-me app-state mutation. Unlike a revoke, these rows leave no
// tombstone in the local transcript.
func (s *Server) deleteMessagesForMe(chat string, ids []string) error {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return fmt.Errorf("metadata store not open")
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := tx.Exec(`DELETE FROM messages WHERE chat_id = ? AND id = ?`, chat, id); err != nil {
			_ = tx.Rollback()
			return err
		}
		if _, err := tx.Exec(`DELETE FROM reactions WHERE msg_id = ?`, id); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	if err := refreshConversationPreviewTx(tx, chat); err != nil {
		_ = tx.Rollback()
		return err
	}
	return tx.Commit()
}

// refreshConversationPreviewTx recomputes the list-row preview and timestamp
// after rows disappear or become tombstones. The unread count is chat-level
// state rather than per-message state, so only an empty transcript clears it;
// otherwise the app-state truth stays authoritative.
func refreshConversationPreviewTx(tx *sql.Tx, chat string) error {
	var id, preview string
	var ts int64
	var revoked bool
	err := tx.QueryRow(`SELECT id, COALESCE(text, ''), timestamp, COALESCE(revoked, 0)
		FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT 1`, chat).Scan(&id, &preview, &ts, &revoked)
	if err == sql.ErrNoRows {
		_, err = tx.Exec(`UPDATE conversations SET last_msg_time = 0, preview = '', unread = 0, mentioned = 0 WHERE jid = ?`, chat)
		return err
	}
	if err != nil {
		return err
	}
	if revoked {
		preview = "message deleted"
	}
	_, err = tx.Exec(`UPDATE conversations SET last_msg_time = ?, preview = ? WHERE jid = ?`, ts, preview, chat)
	return err
}

func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "%", `\%`)
	s = strings.ReplaceAll(s, "_", `\_`)
	return s
}

func (m storedMessage) toWire() Message {
	name := m.contactShort
	if name == "" {
		name = m.contactName
	}
	out := Message{
		ID:         m.id,
		Chat:       m.chatID,
		Sender:     m.contactID,
		SenderName: name,
		FromMe:     m.fromMe,
		Time:       m.timestamp,
		Text:       m.text,
		Media:      m.mediaType,
		ReplyTo:    m.quotedID,
		Revoked:    m.revoked,
	}
	return out
}
