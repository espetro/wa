package sidecar

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"go.mau.fi/whatsmeow/types"
)

// The directory: the contacts, the groups and the communities.
//
// The group metadata itself lives in the WhatsApp app state, not in a table,
// so what the sidecar learns about a group is written into the meta DB here.
// A surface that reads the directory (the CLI, the TUI) then works from the
// same rows the sidecar wrote, in the same order, online or from a snapshot.

// Contact is one contact row in the wire format.
type Contact struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	ShortName  string `json:"short_name,omitempty"`
	Phone      string `json:"phone,omitempty"`
	Profile    string `json:"profile,omitempty"`
	Status     string `json:"status,omitempty"`
	Avatar     string `json:"avatar,omitempty"`
	IsContact  bool   `json:"is_contact"`
	IsBlocked  bool   `json:"is_blocked"`
	UpdatedAt  int64  `json:"updated_at"`
}

// Group is one group row in the wire format.
type Group struct {
	JID             string `json:"jid"`
	Name            string `json:"name"`
	Topic           string `json:"topic,omitempty"`
	Owner           string `json:"owner,omitempty"`
	CreatedAt       int64  `json:"created_at"`
	UpdatedAt       int64  `json:"updated_at"`
	ParticipantCount int   `json:"participant_count"`
	CommunityJID    string `json:"community_jid,omitempty"`
	IsCommunity     bool   `json:"is_community"`
}

// Participant is one member of a group in the wire format.
type Participant struct {
	GroupJID  string `json:"group"`
	ContactID string `json:"contact"`
	Role      string `json:"role,omitempty"`
	AddedAt   int64  `json:"added_at"`
	Name      string `json:"name,omitempty"`
}

// Community is one community row in the wire format.
type Community struct {
	JID       string `json:"jid"`
	Name      string `json:"name"`
	Owner     string `json:"owner,omitempty"`
	CreatedAt int64  `json:"created_at"`
	GroupCount int   `json:"group_count"`
}

// CommunityGroup is one group that belongs to a community.
type CommunityGroup struct {
	CommunityJID string `json:"community"`
	GroupJID     string `json:"group"`
	Name         string `json:"name,omitempty"`
}

// GroupInfo is the answer to a group query: the group and its members.
type GroupInfo struct {
	Group        Group         `json:"group"`
	Participants []Participant `json:"participants"`
}

// directoryDB returns the meta DB, or an error when it is not open.
func (s *Server) directoryDB() (*sql.DB, error) {
	s.mu.RLock()
	db := s.meta
	s.mu.RUnlock()
	if db == nil {
		return nil, fmt.Errorf("metadata store not open")
	}
	return db, nil
}

// upsertContact writes one contact into the directory.
func (s *Server) upsertContact(tx *sql.Tx, c Contact) error {
	_, err := tx.Exec(`INSERT INTO contacts
		(id, name, short_name, phone, profile, status, status_expires, avatar, is_my_contact, is_blocked, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
			short_name = CASE WHEN excluded.short_name != '' THEN excluded.short_name ELSE contacts.short_name END,
			phone = CASE WHEN excluded.phone != '' THEN excluded.phone ELSE contacts.phone END,
			profile = CASE WHEN excluded.profile != '' THEN excluded.profile ELSE contacts.profile END,
			status = CASE WHEN excluded.status != '' THEN excluded.status ELSE contacts.status END,
			avatar = CASE WHEN excluded.avatar != '' THEN excluded.avatar ELSE contacts.avatar END,
			is_my_contact = excluded.is_my_contact,
			is_blocked = excluded.is_blocked,
			updated_at = excluded.updated_at`,
		c.ID, c.Name, c.ShortName, c.Phone, c.Profile, c.Status, int64(0), c.Avatar,
		boolToInt(c.IsContact), boolToInt(c.IsBlocked), c.UpdatedAt)
	return err
}

// upsertGroup writes one group into the directory.
func (s *Server) upsertGroup(tx *sql.Tx, g Group) error {
	_, err := tx.Exec(`INSERT INTO groups
		(jid, name, topic, owner, created_at, updated_at, participant_count, community_jid, is_community)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(jid) DO UPDATE SET
			name = CASE WHEN excluded.name != '' THEN excluded.name ELSE groups.name END,
			topic = CASE WHEN excluded.topic != '' THEN excluded.topic ELSE groups.topic END,
			owner = CASE WHEN excluded.owner != '' THEN excluded.owner ELSE groups.owner END,
			created_at = CASE WHEN excluded.created_at != 0 THEN excluded.created_at ELSE groups.created_at END,
			updated_at = excluded.updated_at,
			participant_count = excluded.participant_count,
			community_jid = CASE WHEN excluded.community_jid != '' THEN excluded.community_jid ELSE groups.community_jid END,
			is_community = excluded.is_community`,
		g.JID, g.Name, g.Topic, g.Owner, g.CreatedAt, g.UpdatedAt, g.ParticipantCount,
		g.CommunityJID, boolToInt(g.IsCommunity))
	return err
}

// upsertParticipant writes one member of a group into the directory.
func (s *Server) upsertParticipant(tx *sql.Tx, p Participant) error {
	_, err := tx.Exec(`INSERT INTO participants (group_jid, contact_id, role, added_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(group_jid, contact_id) DO UPDATE SET
			role = CASE WHEN excluded.role != '' THEN excluded.role ELSE participants.role END,
			added_at = excluded.added_at`,
		p.GroupJID, p.ContactID, p.Role, p.AddedAt)
	return err
}

// upsertCommunity writes one community into the directory.
func (s *Server) upsertCommunity(tx *sql.Tx, c Community) error {
	_, err := tx.Exec(`INSERT INTO communities (jid, name, owner, created_at, group_count)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(jid) DO UPDATE SET
			name = CASE WHEN excluded.name != '' THEN excluded.name ELSE communities.name END,
			owner = CASE WHEN excluded.owner != '' THEN excluded.owner ELSE communities.owner END,
			created_at = CASE WHEN excluded.created_at != 0 THEN excluded.created_at ELSE communities.created_at END,
			group_count = excluded.group_count`,
		c.JID, c.Name, c.Owner, c.CreatedAt, c.GroupCount)
	return err
}

// upsertCommunityMember records that a group belongs to a community.
func (s *Server) upsertCommunityMember(tx *sql.Tx, communityJID, groupJID string) error {
	_, err := tx.Exec(`INSERT INTO community_members (community_jid, group_jid) VALUES (?, ?)
		ON CONFLICT(community_jid, group_jid) DO NOTHING`, communityJID, groupJID)
	return err
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// contacts reads the contact directory.
func (s *Server) contacts(limit int) ([]Contact, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT id, COALESCE(name, ''), COALESCE(short_name, ''), COALESCE(phone, ''),
		COALESCE(profile, ''), COALESCE(status, ''), COALESCE(avatar, ''),
		COALESCE(is_my_contact, 0), COALESCE(is_blocked, 0), COALESCE(updated_at, 0)
		FROM contacts ORDER BY COALESCE(name, '') COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Contact{}
	for rows.Next() {
		var c Contact
		var isContact, isBlocked int
		if err := rows.Scan(&c.ID, &c.Name, &c.ShortName, &c.Phone, &c.Profile, &c.Status,
			&c.Avatar, &isContact, &isBlocked, &c.UpdatedAt); err != nil {
			return nil, err
		}
		c.IsContact = isContact != 0
		c.IsBlocked = isBlocked != 0
		out = append(out, c)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, rows.Err()
}

// groups reads the group directory.
func (s *Server) groups(limit int) ([]Group, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT jid, COALESCE(name, ''), COALESCE(topic, ''), COALESCE(owner, ''),
		COALESCE(created_at, 0), COALESCE(updated_at, 0), COALESCE(participant_count, 0),
		COALESCE(community_jid, ''), COALESCE(is_community, 0)
		FROM groups ORDER BY COALESCE(name, '') COLLATE NOCASE, jid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Group{}
	for rows.Next() {
		var g Group
		var isCommunity int
		if err := rows.Scan(&g.JID, &g.Name, &g.Topic, &g.Owner, &g.CreatedAt, &g.UpdatedAt,
			&g.ParticipantCount, &g.CommunityJID, &isCommunity); err != nil {
			return nil, err
		}
		g.IsCommunity = isCommunity != 0
		out = append(out, g)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, rows.Err()
}

// participants reads the members of one group.
func (s *Server) participants(groupJID string) ([]Participant, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT p.group_jid, p.contact_id, COALESCE(p.role, ''), COALESCE(p.added_at, 0),
		COALESCE(c.name, '')
		FROM participants p LEFT JOIN contacts c ON c.id = p.contact_id
		WHERE p.group_jid = ?
		ORDER BY COALESCE(c.name, '') COLLATE NOCASE, p.contact_id`, groupJID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Participant{}
	for rows.Next() {
		var p Participant
		if err := rows.Scan(&p.GroupJID, &p.ContactID, &p.Role, &p.AddedAt, &p.Name); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// communities reads the community directory.
func (s *Server) communities(limit int) ([]Community, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT jid, COALESCE(name, ''), COALESCE(owner, ''),
		COALESCE(created_at, 0), COALESCE(group_count, 0)
		FROM communities ORDER BY COALESCE(name, '') COLLATE NOCASE, jid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Community{}
	for rows.Next() {
		var c Community
		if err := rows.Scan(&c.JID, &c.Name, &c.Owner, &c.CreatedAt, &c.GroupCount); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, rows.Err()
}

// communityGroups reads the groups that belong to one community.
func (s *Server) communityGroups(communityJID string) ([]CommunityGroup, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(`SELECT m.community_jid, m.group_jid, COALESCE(g.name, '')
		FROM community_members m LEFT JOIN groups g ON g.jid = m.group_jid
		WHERE m.community_jid = ?
		ORDER BY COALESCE(g.name, '') COLLATE NOCASE, m.group_jid`, communityJID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []CommunityGroup{}
	for rows.Next() {
		var cg CommunityGroup
		if err := rows.Scan(&cg.CommunityJID, &cg.GroupJID, &cg.Name); err != nil {
			return nil, err
		}
		out = append(out, cg)
	}
	return out, rows.Err()
}

// groupInfo answers a group query: the group row and its members.
//
// The name is filled in from the live chat name when the directory has
// none, so a group the sidecar has seen in a message but has never stored
// still shows something readable.
func (s *Server) groupInfo(groupJID string) (GroupInfo, error) {
	db, err := s.directoryDB()
	if err != nil {
		return GroupInfo{}, err
	}
	var g Group
	var isCommunity int
	err = db.QueryRow(`SELECT jid, COALESCE(name, ''), COALESCE(topic, ''), COALESCE(owner, ''),
		COALESCE(created_at, 0), COALESCE(updated_at, 0), COALESCE(participant_count, 0),
		COALESCE(community_jid, ''), COALESCE(is_community, 0)
		FROM groups WHERE jid = ?`, groupJID).Scan(&g.JID, &g.Name, &g.Topic, &g.Owner, &g.CreatedAt,
		&g.UpdatedAt, &g.ParticipantCount, &g.CommunityJID, &isCommunity)
	if err == sql.ErrNoRows {
		// The group is not in the directory yet: it may still be a known
		// chat, so the answer carries what is known about it.
		g = Group{JID: groupJID}
	} else if err != nil {
		return GroupInfo{}, err
	}
	g.IsCommunity = isCommunity != 0
	if g.Name == "" {
		if jid, perr := types.ParseJID(groupJID); perr == nil {
			g.Name = s.chatName(context.Background(), jid)
		}
	}
	if g.Name == "" {
		g.Name = groupJID
	}
	parts, err := s.participants(groupJID)
	if err != nil {
		return GroupInfo{}, err
	}
	if g.ParticipantCount == 0 {
		g.ParticipantCount = len(parts)
	}
	return GroupInfo{Group: g, Participants: parts}, nil
}

// communityInfo answers a community query: the community and its groups.
func (s *Server) communityInfo(communityJID string) (map[string]any, error) {
	db, err := s.directoryDB()
	if err != nil {
		return nil, err
	}
	var c Community
	err = db.QueryRow(`SELECT jid, COALESCE(name, ''), COALESCE(owner, ''),
		COALESCE(created_at, 0), COALESCE(group_count, 0) FROM communities WHERE jid = ?`, communityJID).
		Scan(&c.JID, &c.Name, &c.Owner, &c.CreatedAt, &c.GroupCount)
	if err == sql.ErrNoRows {
		c = Community{JID: communityJID}
	} else if err != nil {
		return nil, err
	}
	groups, err := s.communityGroups(communityJID)
	if err != nil {
		return nil, err
	}
	if c.GroupCount == 0 {
		c.GroupCount = len(groups)
	}
	return map[string]any{"community": c, "groups": groups}, nil
}

// syncDirectoryFromChats fills the directory from the conversations the
// sidecar already knows, so a group shows up in the list even before the
// app state has been read.
//
// It never overwrites a richer row: the name a contact already has wins
// over the chat name.
func (s *Server) syncDirectoryFromChats() error {
	db, err := s.directoryDB()
	if err != nil {
		return err
	}
	rows, err := db.Query(`SELECT jid, COALESCE(name, ''), COALESCE(last_msg_time, 0) FROM conversations`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type chatRow struct {
		jid  string
		name string
		ts   int64
	}
	var found []chatRow
	for rows.Next() {
		var c chatRow
		if err := rows.Scan(&c.jid, &c.name, &c.ts); err != nil {
			return err
		}
		found = append(found, c)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, c := range found {
		if strings.HasSuffix(c.jid, "@g.us") || strings.HasSuffix(c.jid, "@community") {
			if err := s.upsertGroup(tx, Group{
				JID:       c.jid,
				Name:      c.name,
				UpdatedAt: c.ts,
			}); err != nil {
				return err
			}
			continue
		}
		if err := s.upsertContact(tx, Contact{
			ID:        c.jid,
			Name:      c.name,
			UpdatedAt: c.ts,
		}); err != nil {
			return err
		}
	}
	return tx.Commit()
}
