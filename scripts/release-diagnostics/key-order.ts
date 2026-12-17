import { DraftStore } from "../../hub/src/drafts.ts"
import { projectMessage, type ChatRef, type Message, type Profile } from "../../hub/src/profile.ts"

const chat: ChatRef = { id: "c_fixture", name: "Fixture" }
const profile: Profile = {
  name: "fixture",
  readChats: ["*"],
  readWindowDays: null,
  readFields: ["time", "text", "sender", "media"],
  draftChats: ["*"],
}
let now = 100
const drafts = new DraftStore({ now: () => now++ })
drafts.put(profile, chat, "agent", "first")
const draft = drafts.put(profile, chat, "agent", "second", { note: "note", replyTo: "m0" })
const message: Message = {
  id: "m1",
  chat,
  sender: "123@s.whatsapp.net",
  senderName: "Fixture Sender",
  text: "hello",
  time: 99,
  hasMedia: true,
}
const projection = projectMessage(profile, message, (value) => `alias:${value}`, now)

console.log(JSON.stringify({
  draft,
  draftKeys: Object.keys(draft),
  projection,
  projectionKeys: Object.keys(projection ?? {}),
}))
