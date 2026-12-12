import type { Chat } from "./model.ts"

/** Fake chat rows for tests and the draft-badge mock. No real names or bodies. */
export const fixtureChats: Chat[] = [
  {
    id: "15550001111@s.whatsapp.net",
    name: "Ada Example",
    group: false,
    unread: 3,
    mentioned: true,
    pinned: true,
    archived: false,
    lastTime: 1765000000,
    preview: "sounds good, see you then",
    draft: false,
  },
  {
    id: "120363000000@g.us",
    name: "Weekend Hikers",
    group: true,
    unread: 0,
    mentioned: false,
    pinned: false,
    archived: false,
    lastTime: 1764990000,
    preview: "photo",
    draft: true,
  },
  {
    id: "15550002222@s.whatsapp.net",
    name: "Bo Sample",
    group: false,
    unread: 12,
    mentioned: false,
    pinned: false,
    archived: false,
    lastTime: 1764980000,
    preview: "can you send the file?",
    draft: false,
  },
  {
    id: "15550003333@s.whatsapp.net",
    name: "Cy Demo",
    group: false,
    unread: 0,
    mentioned: false,
    pinned: false,
    archived: true,
    lastTime: 1764900000,
    preview: "thanks!",
    draft: false,
  },
]

/** Chat ids that carry a pending agent draft in the mock. */
export const fixtureDrafts = new Set(["120363000000@g.us"])
