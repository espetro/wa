// The TUI's icons: the glyphs that tell one kind of chat from another.
//
// Every glyph here is a plain Unicode symbol that a terminal draws as text in
// one cell. No emoji: an emoji is drawn in two cells, in color, and it changes
// shape with the platform's font, so the same list looks different in every
// terminal. A symbol from the Basic Multilingual Plane is one cell wide, is
// never promoted to an emoji by a variation selector, and reads the same
// everywhere.
//
// The kind markers are the ones WhatsApp's own lists use:
//
//   @  a one-to-one chat
//   #  a group
//   ⌘  a community: a group of groups
//   ·  the unread dot: a chat has messages the user has not seen
//
// A pinned chat carries no marker of its own: it sits in the Pinned section,
// and the section says it already.

/** The glyph of a one-to-one chat. */
export const ICON_CHAT = "@"

/** The glyph of a group. */
export const ICON_GROUP = "#"

/** The glyph of a community: a group of groups. */
export const ICON_COMMUNITY = "⌘"

/** The glyph of the unread dot on a chat with unseen messages. */
export const ICON_UNREAD = "·"
