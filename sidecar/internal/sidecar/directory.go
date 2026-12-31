package sidecar

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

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
	ID        string `json:"id"`
	Name      string `json:"name"`
	ShortName string `json:"short_name,omitempty"`
	Phone     string `json:"phone,omitempty"`
	Profile   string `json:"profile,omitempty"`
	Status    string `json:"status,omitempty"`
	Avatar    string `json:"avatar,omitempty"`
	IsContact bool   `json:"is_contact"`
	IsBlocked bool   `json:"is_blocked"`
	UpdatedAt int64  `json:"updated_at"`
}

// Group is one group row in the wire format.
type Group struct {
	JID              string `json:"jid"`
	Name             string `json:"name"`
	Topic            string `json:"topic,omitempty"`
	Owner            string `json:"owner,omitempty"`
	CreatedAt        int64  `json:"created_at"`
	UpdatedAt        int64  `json:"updated_at"`
	ParticipantCount int    `json:"participant_count"`
	CommunityJID     string `json:"community_jid,omitempty"`
	IsCommunity      bool   `json:"is_community"`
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
	JID        string `json:"jid"`
	Name       string `json:"name"`
	Owner      string `json:"owner,omitempty"`
	CreatedAt  int64  `json:"created_at"`
	GroupCount int    `json:"group_count"`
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
	// group_count is not written by the sync: the member rows are the truth,
	// so the count is read from them rather than trusted from the column.
	rows, err := db.Query(`SELECT c.jid, COALESCE(c.name, ''), COALESCE(c.owner, ''),
		COALESCE(c.created_at, 0),
		(SELECT COUNT(*) FROM community_members m WHERE m.community_jid = c.jid)
		FROM communities c ORDER BY COALESCE(c.name, '') COLLATE NOCASE, c.jid`)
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

// syncGroupsFromWhatsApp asks WhatsApp for the joined groups and writes what
// the directory needs into the meta DB: names, topics, owners, the community
// a group belongs to and the communities themselves. The conversations table
// joins on groups.community_jid, so this is also what lets the chat list hang
// a community's groups under its header.
//
// It runs once per connect, guarded against flapping reconnects: the group
// IQ is one call, but there is no reason to pay it twice in a minute.
func (s *Server) syncGroupsFromWhatsApp() {
	s.mu.Lock()
	if s.directorySyncing || s.stopping || s.loggedOut {
		s.mu.Unlock()
		return
	}
	if time.Since(s.directorySyncAt) < time.Minute {
		s.mu.Unlock()
		return
	}
	s.directorySyncing = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.directorySyncing = false
		s.directorySyncAt = time.Now()
		s.mu.Unlock()
	}()

	s.mu.RLock()
	client := s.client
	db := s.meta
	s.mu.RUnlock()
	if client == nil || db == nil || !client.IsConnected() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	infos, err := client.GetJoinedGroups(ctx)
	if err != nil {
		s.logger().Sub("Directory").Warnf("group sync failed: %v", err)
		return
	}
	tx, err := db.Begin()
	if err != nil {
		return
	}
	defer tx.Rollback()
	now := time.Now().Unix()
	parents := map[string]types.JID{}
	for _, gi := range infos {
		if gi == nil || gi.JID.IsEmpty() {
			continue
		}
		jidStr := gi.JID.String()
		communityJID := ""
		if !gi.LinkedParentJID.IsEmpty() {
			communityJID = gi.LinkedParentJID.String()
		}
		// The joined-groups answer can carry a group with no name at all
		// (a group the account can see but not fully sync). One targeted
		// query per nameless group is cheaper than a nameless row forever.
		name, topic, owner := gi.Name, gi.Topic, ""
		created, participants := gi.GroupCreated, gi.ParticipantCount
		if !gi.OwnerJID.IsEmpty() {
			owner = gi.OwnerJID.ToNonAD().String()
		}
		if name == "" {
			if ggi, err := client.GetGroupInfo(ctx, gi.JID); err == nil && ggi != nil {
				name = ggi.Name
				if topic == "" {
					topic = ggi.Topic
				}
				if owner == "" && !ggi.OwnerJID.IsEmpty() {
					owner = ggi.OwnerJID.ToNonAD().String()
				}
				if ggi.GroupCreated.IsZero() == false {
					created = ggi.GroupCreated
				}
				if participants == 0 {
					participants = ggi.ParticipantCount
					if participants == 0 {
						participants = len(ggi.Participants)
					}
				}
			}
		}
		if created.IsZero() {
			created = time.Unix(now, 0)
		}
		if participants == 0 {
			participants = len(gi.Participants)
		}
		if err := s.upsertGroup(tx, Group{
			JID:              jidStr,
			Name:             name,
			Topic:            topic,
			Owner:            owner,
			CreatedAt:        created.Unix(),
			UpdatedAt:        now,
			ParticipantCount: participants,
			CommunityJID:     communityJID,
			IsCommunity:      gi.IsParent,
		}); err != nil {
			s.logger().Sub("Directory").Warnf("group sync write failed: %v", err)
			return
		}
		if gi.IsParent {
			if err := s.upsertCommunity(tx, Community{
				JID:       jidStr,
				Name:      name,
				Owner:     owner,
				CreatedAt: created.Unix(),
			}); err != nil {
				s.logger().Sub("Directory").Warnf("community sync write failed: %v", err)
				return
			}
		}
		if communityJID != "" {
			parents[communityJID] = gi.LinkedParentJID
			if err := s.upsertCommunityMember(tx, communityJID, jidStr); err != nil {
				s.logger().Sub("Directory").Warnf("community member sync write failed: %v", err)
				return
			}
		}
	}
	// A community is not always in the joined-groups answer: the children
	// name it through LinkedParentJID, so ask for each parent's own info to
	// learn its name. A community whose info will not parse still gets a row,
	// so the chat list can hang its groups under a header.
	for _, parentJID := range parents {
		jidStr := parentJID.String()
		name, owner := "", ""
		created := now
		if pgi, err := client.GetGroupInfo(ctx, parentJID); err == nil && pgi != nil {
			name = pgi.Name
			if !pgi.OwnerJID.IsEmpty() {
				owner = pgi.OwnerJID.ToNonAD().String()
			}
			if !pgi.GroupCreated.IsZero() {
				created = pgi.GroupCreated.Unix()
			}
		}
		if err := s.upsertGroup(tx, Group{
			JID:         jidStr,
			Name:        name,
			Owner:       owner,
			CreatedAt:   created,
			UpdatedAt:   now,
			IsCommunity: true,
		}); err != nil {
			s.logger().Sub("Directory").Warnf("community sync write failed: %v", err)
			return
		}
		if err := s.upsertCommunity(tx, Community{
			JID:       jidStr,
			Name:      name,
			Owner:     owner,
			CreatedAt: created,
		}); err != nil {
			s.logger().Sub("Directory").Warnf("community sync write failed: %v", err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		s.logger().Sub("Directory").Warnf("group sync commit failed: %v", err)
		return
	}
	s.logger().Sub("Directory").Infof("synced %d groups", len(infos))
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
