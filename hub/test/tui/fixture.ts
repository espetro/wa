// Synthetic fixture data for the browser rig (scripts/tui-web.ts), served by the same fake hub
// the TUI tests use. Everything here is invented: names, numbers and text. Nothing is read from
// the real hub, its database or any real chat.

import type { FakeChat, FakeDraft, FakeHubExtOptions, FakeMessage } from "./fake-hub-ext.ts"

interface Line {
  from: string | null // null = me
  text: string
  media?: boolean
  reply?: boolean
}

const PEOPLE = ["Ana", "Bo", "Cleo", "Dev", "Ines", "Joaquín", "Mei"]

const LONG =
  "This is a deliberately long message so the transcript has to wrap it across several rows at every width: " +
  "the quick brown fox files an expense report about a lazy dog, attaches three spreadsheets, " +
  "and then asks whether the quarterly numbers include the invented widget line or only the sample one."

const CJK = "今日の会議は午後三時からです。資料は共有フォルダにあります。よろしくお願いします。"

/** A long transcript so scrolling, older-history paging and wrapping all have something to do. */
function longThread(now: number): Line[] {
  const lines: Line[] = []
  const filler = [
    "morning",
    "did anyone look at the sample build",
    "yes, it passes locally",
    "can you resend the file",
    "sure, one sec",
    "thanks!",
    "lunch at one?",
    "works for me",
    "running ten minutes late",
    "no rush",
  ]
  for (let i = 0; i < 40; i++) {
    const from = i % 3 === 0 ? null : PEOPLE[i % PEOPLE.length]!
    lines.push({ from, text: `${filler[i % filler.length]} (${i + 1})` })
    if (i === 7) lines.push({ from: "Ana", text: LONG })
    if (i === 15) lines.push({ from: "Bo", text: "", media: true })
    if (i === 16) lines.push({ from: "Cleo", text: "photo from the invented offsite", media: true })
    if (i === 23) lines.push({ from: null, text: LONG + " " + LONG })
    if (i === 30) lines.push({ from: "Mei", text: CJK })
    if (i === 33) lines.push({ from: "Ines", text: "Reply to the one above", reply: true })
  }
  void now
  return lines
}

function build(chat: FakeChat, lines: Line[], now: number, stepSeconds: number): FakeMessage[] {
  const out: FakeMessage[] = []
  const start = now - lines.length * stepSeconds
  lines.forEach((line, i) => {
    const prev = out[i - 1]
    out.push({
      id: `${chat.chat}-m${i + 1}`,
      chat: chat.chat,
      chatName: chat.name,
      sender: line.from === null ? "me" : `p_${line.from.toLowerCase()}`,
      senderName: line.from === null ? "Me" : line.from,
      fromMe: line.from === null,
      text: line.text,
      time: start + i * stepSeconds,
      hasMedia: line.media === true,
      ...(line.reply && prev ? { replyTo: prev.id } : {}),
    })
  })
  chat.lastTime = now - 2592000
  const last = out[out.length - 1]
  if (last) {
    chat.lastTime = last.time
    chat.preview = last.text !== "" ? last.text : "[media]"
  }
  return out
}

function chat(id: string, name: string, over: Partial<FakeChat> = {}): FakeChat {
  return { chat: id, name, group: false, unread: 0, mentioned: false, pinned: false, archived: false, lastTime: 0, preview: "", ...over }
}

export function fixtureOptions(nowMs: number = Date.now()): FakeHubExtOptions {
  const now = Math.floor(nowMs / 1000)
  const chats: FakeChat[] = [
    chat("c_team", "Sample Team", { group: true, pinned: true, unread: 3, mentioned: true }),
    chat("c_ana", "Ana Fixture", { unread: 1 }),
    chat("c_long", "The Extremely Long Group Name For Layout Testing With Many Words", { group: true, unread: 12 }),
    chat("c_es", "Familia Ejemplo", { group: true, unread: 2 }),
    chat("c_jp", "田中さん (sample)", {}),
    chat("c_emoji", "Café ☕ Crew", { group: true, unread: 0 }),
    chat("c_muted", "Muted Announcements", { group: true, unread: 27 }),
    chat("c_drafty", "Bo Placeholder", { pinned: true }),
    chat("c_old", "Archived Hikers", { group: true, archived: true }),
    chat("c_empty", "Nobody Yet", {}),
  ]
  const by = (id: string): FakeChat => chats.find((c) => c.chat === id)!

  const messages: Record<string, FakeMessage[]> = {
    c_team: build(by("c_team"), longThread(now), now - 600, 90),
    c_ana: build(
      by("c_ana"),
      [
        { from: "Ana", text: "hey, are we still on for the invented demo?" },
        { from: null, text: "yes, 3pm" },
        { from: "Ana", text: "", media: true },
        { from: "Ana", text: "this is the sample slide" },
      ],
      now - 3600,
      240,
    ),
    c_long: build(
      by("c_long"),
      [
        { from: "Dev", text: LONG },
        { from: "Mei", text: "agreed" },
      ],
      now - 7200,
      300,
    ),
    c_es: build(
      by("c_es"),
      [
        { from: "Ines", text: "Buenos días, ¿quién lleva el pan mañana?" },
        { from: "Joaquín", text: "Yo lo llevo, no se preocupen." },
        { from: null, text: "Perfecto, gracias. Nos vemos a las ocho." },
        { from: "Ines", text: "¡Qué bien! Llevaré también las empanadas de ejemplo." },
        { from: "Joaquín", text: "", media: true },
      ],
      now - 1800,
      120,
    ),
    c_jp: build(by("c_jp"), [{ from: "Mei", text: CJK }, { from: null, text: "ありがとう" }], now - 86400, 600),
    c_emoji: build(by("c_emoji"), [{ from: "Cleo", text: "latte art contest ☕🎉" }, { from: "Dev", text: "I vote the third one 🏆" }], now - 5400, 200),
    c_muted: build(by("c_muted"), [{ from: "Dev", text: "Invented maintenance window tonight." }], now - 172800, 60),
    c_drafty: build(by("c_drafty"), [{ from: "Bo", text: "can you send the sample report?" }], now - 900, 60),
    c_old: build(by("c_old"), [{ from: "Cleo", text: "trail map attached" }], now - 604800, 60),
    c_empty: [],
  }

  const drafts: FakeDraft[] = [
    {
      id: "d_fixture_1",
      chat: { id: "c_drafty", name: "Bo Placeholder" },
      agent: "fixture-agent",
      text: "Sending the sample report in a few minutes.",
      state: "pending",
      revision: 1,
      createdAt: now - 300,
      updatedAt: now - 300,
      history: [],
    },
    {
      id: "d_fixture_2",
      chat: { id: "c_es", name: "Familia Ejemplo" },
      agent: "fixture-agent",
      text: "Llego a las ocho con el postre.",
      state: "pending",
      revision: 2,
      createdAt: now - 400,
      updatedAt: now - 200,
      history: [{ text: "Llego a las ocho.", at: now - 400 }],
    },
  ]

  // The fake auth methods let the rig exercise login and logout; a pairing links itself after 20 s.
  return { chats, messages, drafts, auth: { state: "linked", autoLinkMs: 20000 } }
}

/** No chats at all: the empty account every real install starts from. */
export function emptyFixtureOptions(nowMs: number = Date.now()): FakeHubExtOptions {
  void nowMs
  return { chats: [], messages: {}, drafts: [], auth: { state: "linked", autoLinkMs: 20000 } }
}

const BULK_NAMES = [
  "Family",
  "Work",
  "Neighbors",
  "Club",
  "Team",
  "Class",
  "Creche",
  "Fantasy League",
]

/**
 * The hostile archive: the shapes a real WhatsApp history produces that the
 * curated fixture never has. Script-diverse names, a huge chat list, a huge
 * transcript, an unbroken token, media-only messages, an archived chat, a chat
 * with no synced history and a pending draft.
 */
export function hostileFixtureOptions(nowMs: number = Date.now()): FakeHubExtOptions {
  const now = Math.floor(nowMs / 1000)
  const chats: FakeChat[] = [
    chat("h_deva", "नमस्ते Sample समूह", { group: true, unread: 4, mentioned: true }),
    chat("h_ar", "مجموعة تجريبية للعينة", { group: true, unread: 2 }),
    chat("h_he", "קבוצת דוגמה לסIDI", { group: true, unread: 1 }),
    chat("h_zwj", "👨‍👩‍👧‍👦 Sample Family Crew", { group: true, unread: 3 }),
    chat("h_longname", "The Absurdly Long Direct Chat Name That Keeps Going And Going With No End In Sight", {}),
    chat("h_media", "Media Only Archive", { group: true, unread: 6 }),
    chat("h_token", "Token Wall", { group: true, unread: 1 }),
    chat("h_big", "Very Large Transcript", { group: true, unread: 99, pinned: true }),
    chat("h_archived", "Archived Noise", { group: true, archived: true, unread: 5 }),
    chat("h_unsynced", "Not Yet Synced Chat", {}),
  ]
  const by = (id: string): FakeChat => chats.find((c) => c.chat === id)!

  const messages: Record<string, FakeMessage[]> = {
    h_deva: build(
      by("h_deva"),
      [
        { from: "अनन्या", text: "नमस्ते, क्या आप आ रहे हैं?" },
        { from: null, text: "हाँ, तीन बजे" },
        { from: "राहुल", text: "मैं भी आ रहा हूँ" },
      ],
      now - 5400,
      300,
    ),
    h_ar: build(
      by("h_ar"),
      [
        { from: "سارة", text: "صباح الخير، من يأتي غداً؟" },
        { from: null, text: "أنا قادمة" },
      ],
      now - 7200,
      600,
    ),
    h_he: build(
      by("h_he"),
      [
        { from: "דנה", text: "בוקר טוב, מי מגיע מחר?" },
        { from: null, text: "אני מגיעה" },
      ],
      now - 9000,
      600,
    ),
    h_zwj: build(
      by("h_zwj"),
      [
        { from: "Cleo", text: "family photo dump tonight 📸" },
        { from: null, text: "send the good ones only" },
      ],
      now - 3600,
      400,
    ),
    h_longname: build(
      by("h_longname"),
      [{ from: "Bo", text: "still here, still typing" }],
      now - 4500,
      300,
    ),
    h_media: build(
      by("h_media"),
      [
        { from: "Ana", text: "", media: true },
        { from: "Bo", text: "", media: true },
        { from: "Cleo", text: "voice note from the field", media: true },
      ],
      now - 6600,
      300,
    ),
    h_token: build(
      by("h_token"),
      [
        {
          from: "Dev",
          text: "check this " + "https://intranet.example.invalid/" + "a".repeat(400) + "?token=" + "Z".repeat(64) + " no spaces at all",
        },
        { from: null, text: "the link wraps forever" },
      ],
      now - 8100,
      300,
    ),
    // h_big gets its transcript below; h_unsynced stays absent, like a chat
    // whose history was never synced: the list knows it, read returns nothing.
  }

  // A transcript far larger than the 50-message page: paging and virtualization
  // have to hold, and the unread badge has to stay honest.
  const big: FakeMessage[] = []
  for (let i = 0; i < 1500; i++) {
    const from = i % 4 === 0 ? null : PEOPLE[i % PEOPLE.length]!
    big.push({
      id: `h_big-m${i + 1}`,
      chat: "h_big",
      chatName: by("h_big").name,
      sender: from === null ? "me" : `p_${from.toLowerCase()}`,
      senderName: from === null ? "Me" : from,
      fromMe: from === null,
      text: `bulk line ${i + 1} of the very large transcript`,
      time: now - (1500 - i) * 60,
      hasMedia: false,
    })
  }
  big[700] = { ...big[700]!, text: "", hasMedia: true }
  big[900] = { ...big[900]!, text: "" + "unbroken".repeat(60), hasMedia: false }
  messages["h_big"] = big
  by("h_big").lastTime = big[big.length - 1]!.time
  by("h_big").preview = "bulk line 1500 of the very large transcript"

  // Real media payloads carry their kind in the text: "[IMAGE]", "[VOICE NOTE] 12s".
  const media = messages["h_media"]!
  media[0] = { ...media[0]!, text: "[IMAGE]" }
  media[1] = { ...media[1]!, text: "[VOICE NOTE] 12s" }

  // A few hundred ordinary chats so the list scrolls and badges stay aligned.
  for (let i = 0; i < 290; i++) {
    const name = `${BULK_NAMES[i % BULK_NAMES.length]} Chat ${i + 1}`
    const c = chat(`h_bulk_${i}`, name, {
      group: i % 3 === 0,
      unread: i % 9 === 0 ? 0 : (i % 7) + 1,
      mentioned: i % 23 === 0,
      lastTime: now - (i + 1) * 5400,
      preview: `last message ${i + 1}`,
    })
    chats.push(c)
    if (i % 17 === 0) {
      messages[c.chat] = [
        {
          id: `${c.chat}-m1`,
          chat: c.chat,
          chatName: c.name,
          sender: "p_ana",
          senderName: "Ana",
          fromMe: false,
          text: `hello from bulk chat ${i + 1}`,
          time: c.lastTime,
          hasMedia: false,
        },
      ]
    }
  }

  const drafts: FakeDraft[] = [
    {
      id: "d_hostile_1",
      chat: { id: "h_big", name: by("h_big").name },
      agent: "fixture-agent",
      text: "Draft waiting at the bottom of a huge transcript.",
      state: "pending",
      revision: 1,
      createdAt: now - 120,
      updatedAt: now - 60,
      history: [],
    },
  ]

  return { chats, messages, drafts, auth: { state: "linked", autoLinkMs: 20000 } }
}
