// The registry of wa's user flows.
//
// Every user-visible flow of the product is here as a state machine: the
// states a thing can be in, the actions that move it, and the edges between
// them. Each flow also says what wa does with it today (`status`) and, when
// the flow is not complete, why the rest is not built yet (`reason`).
//
// The `implementedBy` entries are the proof of the status. They point at
// modules in this repository and at the names those modules export, and
// hub/test/flows/registry.test.ts checks every one of them against the file
// on disk. A flow that claims to be implemented but points at nothing that
// exists fails the test.
//
// The status of each flow is deliberately not the same as "wa has code for
// it". A flow is `implemented` only when the whole path works end to end for
// a user. Where wa does part of a flow, the flow is `partial` and the
// `gaps` say what is missing.
//
// docs/USER-FLOWS.md is the prose version of this file, and
// hub/test/flows/doc-sync.test.ts checks that the two agree.

import type { EntityDefinition, FlowDefinition, FlowRegistry } from "./types.ts"

/** The version of the model. Bumped when a flow changes shape or status. */
export const REGISTRY_VERSION = "1.0.0"

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

const accountEntity: EntityDefinition = {
  id: "account",
  title: "Account",
  summary:
    "A wa account is a WhatsApp identity the user controls: the linked device, the profile that carries its capabilities, and the tokens that act on it. The device side of the account is what the onboarding flows move; the profile side is what the account-management flows move.",
  initial: "unpaired",
  states: [
    { id: "unpaired", description: "No linked device and no session on disk." },
    { id: "pairing", description: "A pairing wizard is running or waiting for the phone." },
    { id: "linked", description: "The device is linked and a session exists." },
    { id: "warming-up", description: "Linked recently: reading is allowed, sending is not." },
    { id: "logged-out", description: "WhatsApp logged the device out; wa says so and waits." },
  ],
  actions: [
    { id: "pair", description: "Start the pairing wizard (code or QR)." },
    { id: "link", description: "The phone confirmed the link." },
    { id: "warmup-elapsed", description: "The read-only warmup window passed." },
    { id: "logout-detected", description: "The sidecar reported that the device is logged out." },
    { id: "unlink-manual", description: "The user unlinked the device on the phone." },
    { id: "re-pair", description: "A new pairing wizard replaces the old session." },
  ],
  transitions: [
    { from: "unpaired", action: "pair", to: "pairing" },
    { from: "pairing", action: "link", to: "warming-up", guard: "session-written" },
    { from: "warming-up", action: "warmup-elapsed", to: "linked" },
    { from: "warming-up", action: "logout-detected", to: "logged-out" },
    { from: "linked", action: "logout-detected", to: "logged-out" },
    { from: "logged-out", action: "unlink-manual", to: "unpaired" },
    { from: "logged-out", action: "re-pair", to: "pairing" },
    { from: "logged-out", action: "pair", to: "pairing" },
  ],
  kinds: [
    {
      id: "device",
      label: "Linked device",
      status: "implemented",
      reason: "shipped",
      how: "The linked device is the session in wa's state directory. wa pairs it, keeps it, and reports when WhatsApp logs it out.",
      implementedBy: [
        { module: "hub/src/onboard/onboard.ts", exports: ["sessionDbPath", "sessionExists", "loadOnboard"], note: "The session on disk and the pairing record." },
      ],
    },
    {
      id: "profile",
      label: "Capability profile",
      status: "implemented",
      reason: "shipped",
      how: "A profile is a named set of capabilities (which chats, which window, which fields, which chats may be drafted in). The hub resolves profiles from $XDG_CONFIG_HOME/wa/profiles.json, and wa account create, update, delete, list and select are the supported way to write that file.",
      implementedBy: [
        { module: "hub/src/profile.ts", exports: ["resolveProfile", "canRead", "canDraft", "projectMessage"], note: "Resolves a profile and enforces it." },
        { module: "hub/src/daemon/main.ts", exports: ["loadProfiles", "defaultProfilesPath"], note: "Reads the profiles file." },
        { module: "hub/src/cli/account.ts", exports: ["createAccountProfile", "updateAccountProfile", "removeAccountProfile", "resolveAccount"], note: "The operations the account commands and the MCP tools share." },
        { module: "hub/src/cli/account-command.ts", exports: ["runAccountCommand"], note: "The wa account commands." },
      ],
    },
    {
      id: "token",
      label: "Bearer token",
      status: "implemented",
      reason: "shipped",
      how: "A token is a bearer secret that binds a client to a profile. The human token lives in human.token and is created on first start; agent tokens live in tokens.json. wa token create mints one, wa token list shows them and wa token revoke takes one away.",
      implementedBy: [
        { module: "hub/src/daemon/tokens.ts", exports: ["TokenStore", "TokenIdentity"], note: "Creates, resolves and revokes tokens." },
        { module: "hub/src/cli/account-command.ts", exports: ["runTokenCommand"], note: "The wa token list and wa token revoke commands." },
      ],
    },
  ],
}

const chatEntity: EntityDefinition = {
  id: "chat",
  title: "Chat",
  summary:
    "A chat is a conversation with one contact or one group. WhatsApp delivers chats, wa lists them, and the user reads and writes inside them. A chat only exists for wa once WhatsApp has delivered it: wa never starts a conversation on its own.",
  initial: "unknown",
  states: [
    { id: "unknown", description: "Not in the chat directory yet." },
    { id: "listed", description: "Delivered by WhatsApp and listed by the hub." },
    { id: "unread", description: "Listed with unread messages or a mention." },
    { id: "read", description: "Listed and marked read." },
    { id: "selected", description: "Open in the TUI." },
  ],
  actions: [
    { id: "list", description: "The hub asks the sidecar for the chat directory." },
    { id: "receive", description: "A message arrived in this chat." },
    { id: "mark-read", description: "The user marked the chat read." },
    { id: "select", description: "The user opened the chat in the TUI." },
  ],
  transitions: [
    { from: "unknown", action: "list", to: "listed" },
    { from: "listed", action: "receive", to: "unread" },
    { from: "unread", action: "mark-read", to: "read" },
    { from: "read", action: "receive", to: "unread" },
    { from: "listed", action: "select", to: "selected" },
    { from: "unread", action: "select", to: "selected" },
    { from: "read", action: "select", to: "selected" },
    { from: "selected", action: "mark-read", to: "read" },
  ],
  kinds: [
    {
      id: "direct",
      label: "Direct chat",
      status: "implemented",
      reason: "shipped",
      how: "A one-to-one chat, addressed by JID.",
      implementedBy: [
        { module: "hub/src/ports.ts", exports: ["ChatSummary"], note: "The chat shape the hub works with." },
      ],
    },
    {
      id: "group",
      label: "Group chat",
      status: "implemented",
      reason: "shipped",
      how: "A group chat, addressed by group JID, listed like any other chat.",
      implementedBy: [
        { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Reads the chat list from the sidecar, groups included." },
      ],
    },
    {
      id: "new",
      label: "New chat (not yet in the directory)",
      status: "not-implemented",
      reason: "need",
      how: "wa cannot open a conversation that WhatsApp has not delivered yet. The hub resolves chat references against the chat directory only, and a bare phone number is not a WhatsApp JID, so there is no way to start a conversation from a number.",
      implementedBy: [],
    },
  ],
}

const messageEntity: EntityDefinition = {
  id: "message",
  title: "Message",
  summary:
    "A message is one item in a chat. wa models every message as the same thing with a body of text plus a flag that says what kind of message it is, so a reader never has to know the difference to read a chat. The kinds below say which of them wa carries fully.",
  initial: "received",
  states: [
    { id: "received", description: "Delivered by the sidecar into the store." },
    { id: "unread", description: "Received and counted as unread in its chat." },
    { id: "read", description: "Read by the user or marked read." },
    { id: "drafted", description: "An agent wrote a draft that is waiting for a human." },
    { id: "approved", description: "A human approved the draft and it was sent." },
    { id: "sent", description: "Sent to WhatsApp." },
    { id: "discarded", description: "The draft was thrown away." },
    { id: "stale", description: "The draft was written before a newer message arrived." },
    { id: "expired", description: "The draft outlived its time to live." },
  ],
  actions: [
    { id: "arrive", description: "The sidecar delivered the message." },
    { id: "mark-read", description: "The message was read." },
    { id: "draft", description: "An agent wrote the draft." },
    { id: "approve", description: "A human approved and sent the draft." },
    { id: "discard", description: "A human discarded the draft." },
    { id: "stale", description: "A newer message arrived after the draft was written." },
    { id: "expire", description: "The draft passed its time to live." },
  ],
  transitions: [
    { from: "received", action: "arrive", to: "unread" },
    { from: "unread", action: "mark-read", to: "read" },
    { from: "received", action: "draft", to: "drafted" },
    { from: "drafted", action: "approve", to: "approved" },
    { from: "drafted", action: "discard", to: "discarded" },
    { from: "drafted", action: "stale", to: "stale" },
    { from: "drafted", action: "expire", to: "expired" },
    { from: "stale", action: "approve", to: "approved" },
    { from: "stale", action: "discard", to: "discarded" },
  ],
  kinds: [
    {
      id: "markdown-text",
      label: "Markdown text",
      status: "partial",
      reason: "stability",
      how: "Plain text is carried end to end: sent, received, searched, projected to agents. Markdown is not interpreted. A message body keeps its asterisks and backticks as characters, and neither the TUI nor the agent projection renders emphasis.",
      implementedBy: [
        { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "Sends and returns message text." },
        { module: "hub/src/profile.ts", exports: ["projectMessage"], note: "Projects message text to agent profiles." },
        { module: "hub/src/tui/view.ts", exports: ["transcriptRows", "copyLine"], note: "Draws message text in the TUI." },
      ],
    },
    {
      id: "image",
      label: "Image",
      status: "partial",
      reason: "stability",
      how: "An image arrives as a media tag in the text, for example [IMAGE], plus a media flag on the message. The picture itself is not fetched, stored or shown, and wa cannot send one.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Tags image content and sets the media kind." },
        { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Reads the media flag." },
      ],
    },
    {
      id: "audio",
      label: "Audio",
      status: "partial",
      reason: "stability",
      how: "A voice note arrives as [VOICE NOTE] with its length in the text plus a media flag. wa does not download or play the audio, and cannot send one.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Tags voice notes and sets the media kind." },
        { module: "hub/src/ports.ts", exports: ["NetMessage"], note: "Carries the media flag." },
      ],
    },
    {
      id: "attachment",
      label: "Attachment",
      status: "partial",
      reason: "stability",
      how: "A document arrives as [DOCUMENT] with its file name plus a media flag. wa does not fetch the file and cannot attach one.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Tags documents and sets the media kind." },
        { module: "hub/src/ports.ts", exports: ["NetMessage"], note: "Carries the media flag." },
      ],
    },
    {
      id: "sticker",
      label: "Sticker",
      status: "partial",
      reason: "stability",
      how: "A sticker arrives as [STICKER] plus a media flag. wa does not carry the sticker image itself.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Tags stickers and sets the media kind." },
      ],
    },
    {
      id: "poll",
      label: "Poll",
      status: "partial",
      reason: "stability",
      how: "A poll arrives as [POLL] with the poll name. The options and the votes do not reach the hub, and wa cannot create a poll.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Tags polls with their name." },
      ],
    },
    {
      id: "reaction",
      label: "Reaction",
      status: "partial",
      reason: "stability",
      how: "A reaction arrives as its own event: the emoji, the chat, the message it answers and who sent it. wa shows reactions and streams them to watchers, but it cannot send one and does not keep reactions with the message.",
      implementedBy: [
        { module: "hub/src/ports.ts", exports: ["NetEvent"], note: "The reaction event shape." },
        { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Delivers reaction events." },
      ],
    },
    {
      id: "forward",
      label: "Forward",
      status: "partial",
      reason: "stability",
      how: "The sidecar notices that a message was forwarded and stores the flag in its metadata database, but the flag is not part of the wire shape, so the hub and the TUI never see it.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Stores the forwarded flag." },
      ],
    },
    {
      id: "reply",
      label: "Reply",
      status: "implemented",
      reason: "shipped",
      how: "A reply carries the id of the message it answers. wa can send one (wa send --reply-to, and the TUI composer), and the message it answers arrives with the id attached.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/commands.go", note: "The reply method on the sidecar." },
        { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Maps a send with a reply target onto the reply method." },
        { module: "hub/src/ports.ts", exports: ["NetMessage"], note: "Carries the reply target id." },
      ],
    },
    {
      id: "edit",
      label: "Edit",
      status: "partial",
      reason: "stability",
      how: "When a message is edited, the sidecar stores the new text and marks the message edited. The edited flag is not on the wire, so the hub shows the new text without saying that it was edited.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Stores the edited text and flag." },
      ],
    },
    {
      id: "revoke",
      label: "Revoke",
      status: "partial",
      reason: "stability",
      how: "When a message is revoked, the sidecar marks it revoked in its metadata database. The flag is not on the wire, so the hub keeps showing the message.",
      implementedBy: [
        { module: "sidecar/internal/sidecar/events.go", note: "Marks the message revoked." },
      ],
    },
  ],
}

const daemonEntity: EntityDefinition = {
  id: "daemon",
  title: "Daemon",
  summary:
    "The daemon is the wa process that serves the hub: it owns the endpoint clients connect to, it keeps the session, the tokens and the drafts, and it runs the WhatsApp sidecar next to it. The daemon is a thing the user starts, stops and restarts, so it has states of its own. Every state below says how a user can tell it apart, because the difference between a daemon that is up and a daemon that is up but cut off from WhatsApp is the difference between a working wa and a wa that cannot send.",
  initial: "not-running",
  states: [
    {
      id: "not-running",
      description:
        "No daemon process. The user can tell it apart because wa daemon status says stopped, the published endpoint does not answer, and there is no pid in the state directory (or the pid there belongs to a process that is gone).",
    },
    {
      id: "starting",
      description:
        "The daemon process has been spawned but the published endpoint does not accept clients yet. The user can tell it apart because the endpoint is being waited for and wa daemon status still says stopped; if it never comes up, the hub log says why.",
    },
    {
      id: "running",
      description:
        "The published endpoint accepts clients. The user can tell it apart because wa daemon status says running and every command that needs the hub answers.",
    },
    {
      id: "sidecar-unreachable",
      description:
        "The daemon is up and serving clients, but the WhatsApp sidecar it depends on does not answer, so reading and sending fail. The user can tell it apart because wa daemon status still says running while wa doctor and the daily commands report that the connection is down.",
    },
    {
      id: "stopping",
      description:
        "The daemon has been asked to stop and has not exited yet. The user can tell it apart because the endpoint stops answering while the process is still there.",
    },
    {
      id: "restarting",
      description:
        "The old daemon is gone and a new one is on its way up. The user can tell it apart because the endpoint is silent for a moment between the two daemons, and wa daemon restart names both the old pid and the new one.",
    },
  ],
  actions: [
    { id: "start", description: "wa daemon start, or an implicit start by a command that needs the hub." },
    { id: "stop", description: "wa daemon stop." },
    { id: "restart", description: "wa daemon restart." },
    { id: "status", description: "wa daemon status asks the daemon how it is doing." },
    { id: "probe", description: "The doctor probes the hub endpoint and the sidecar endpoint." },
    { id: "sidecar-check", description: "The sidecar endpoint is probed while the daemon runs." },
    { id: "exit", description: "The daemon process exited." },
  ],
  transitions: [
    { from: "not-running", action: "start", to: "starting" },
    { from: "not-running", action: "restart", to: "starting" },
    { from: "starting", action: "probe", to: "running" },
    { from: "running", action: "status", to: "running" },
    { from: "running", action: "probe", to: "running" },
    { from: "running", action: "sidecar-check", to: "sidecar-unreachable", guard: "sidecar-silent" },
    { from: "running", action: "sidecar-check", to: "running", guard: "sidecar-answers" },
    { from: "running", action: "stop", to: "stopping" },
    { from: "running", action: "restart", to: "restarting" },
    { from: "stopping", action: "exit", to: "not-running" },
    { from: "restarting", action: "probe", to: "running" },
  ],
  kinds: [],
}

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

const onboardingFlows: FlowDefinition[] = [
  {
    id: "onboard.pair-code",
    entity: "account",
    title: "Pair a device with a code",
    summary:
      "The user runs wa pair --phone +15550000001, wa asks the sidecar for a pair code, prints the eight-character code and waits while the phone links the device. When the link lands, wa waits for history sync, writes the session and reports how many chats and messages arrived.",
    status: "implemented",
    reason: "shipped",
    initial: "unpaired",
    states: [
      { id: "unpaired", description: "No session on disk." },
      { id: "spawning", description: "The pairing binary is starting." },
      { id: "code-shown", description: "The code is printed and the user is reading it on the phone." },
      { id: "linking", description: "The phone confirmed the link." },
      { id: "history", description: "WhatsApp is delivering the chat history." },
      { id: "linked", description: "The session is written." },
      { id: "error", description: "The wizard failed." },
    ],
    actions: [
      { id: "pair", description: "wa pair runs and starts the pairing process." },
      { id: "code", description: "The code is known." },
      { id: "success", description: "The phone linked the device." },
      { id: "history-start", description: "WhatsApp started delivering the history." },
      { id: "history-done", description: "History sync finished." },
      { id: "fail", description: "The wizard failed." },
    ],
    transitions: [
      { from: "unpaired", action: "pair", to: "spawning" },
      { from: "spawning", action: "code", to: "code-shown" },
      { from: "code-shown", action: "success", to: "linking" },
      { from: "linking", action: "history-start", to: "history" },
      { from: "history", action: "history-done", to: "linked" },
      { from: "spawning", action: "fail", to: "error" },
      { from: "code-shown", action: "fail", to: "error" },
      { from: "linking", action: "fail", to: "error" },
    ],
    implementedBy: [
      { module: "hub/src/onboard/pair.ts", exports: ["runPair", "parsePairLine", "nodeSpawn"], note: "The pairing wizard and the stage machine." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa pair command." },
      { module: "hub/src/cli/qr.ts", exports: ["qrPlainLines"], note: "Prints the code as plain text." },
    ],
    gaps: [],
  },
  {
    id: "onboard.pair-qr",
    entity: "account",
    title: "Pair a device with a QR code",
    summary:
      "The user runs wa pair --qr, wa renders the pairing payload as a QR code in the terminal and the phone scans it. The rest of the flow is the same as the code flow: link, history sync, session written.",
    status: "implemented",
    reason: "shipped",
    initial: "unpaired",
    states: [
      { id: "unpaired", description: "No session on disk." },
      { id: "spawning", description: "The pairing binary is starting." },
      { id: "qr-shown", description: "The QR code is drawn in the terminal." },
      { id: "linking", description: "The phone scanned the code and linked the device." },
      { id: "history", description: "WhatsApp is delivering the chat history." },
      { id: "linked", description: "The session is written." },
      { id: "error", description: "The wizard failed." },
    ],
    actions: [
      { id: "pair", description: "wa pair --qr runs and starts the pairing process." },
      { id: "qr", description: "The QR payload is known." },
      { id: "success", description: "The phone linked the device." },
      { id: "history-start", description: "WhatsApp started delivering the history." },
      { id: "history-done", description: "History sync finished." },
      { id: "fail", description: "The wizard failed." },
    ],
    transitions: [
      { from: "unpaired", action: "pair", to: "spawning" },
      { from: "spawning", action: "qr", to: "qr-shown" },
      { from: "qr-shown", action: "success", to: "linking" },
      { from: "linking", action: "history-start", to: "history" },
      { from: "history", action: "history-done", to: "linked" },
      { from: "spawning", action: "fail", to: "error" },
      { from: "qr-shown", action: "fail", to: "error" },
      { from: "linking", action: "fail", to: "error" },
    ],
    implementedBy: [
      { module: "hub/src/cli/qr.ts", exports: ["qrTerminalLines", "qrPlainLines"], note: "Draws the QR code in the terminal." },
      { module: "hub/src/tui/qr.ts", exports: ["qrMatrix"], note: "Turns the payload into a matrix." },
      { module: "hub/src/onboard/pair.ts", exports: ["runPair"], note: "The pairing wizard." },
    ],
    gaps: [],
  },
  {
    id: "onboard.re-pair-refusal",
    entity: "account",
    title: "Refuse to re-pair over a device that was linked",
    summary:
      "If a device was linked on this install, wa pair refuses to replace it and says so, because a silent re-pair is how an account gets restricted. The user has to ask for it with --force. wa never re-pairs on its own, not even after a logout. The evidence is the onboarding record and the live link fact, never the store file: every sidecar start creates that file, so on a fresh install it is there and holds no device.",
    status: "implemented",
    reason: "shipped",
    initial: "unpaired",
    states: [
      { id: "unpaired", description: "No device was ever linked on this install." },
      { id: "refused", description: "A device was linked once and the user did not pass --force." },
      { id: "forced", description: "The user passed --force, so the wizard may replace the session." },
      { id: "pairing", description: "The wizard is running." },
    ],
    actions: [
      { id: "pair", description: "wa pair runs." },
      { id: "force", description: "The user passed --force." },
      { id: "device-linked", description: "wa found that a device was linked once, or that one is linked right now." },
      { id: "start", description: "The wizard starts." },
    ],
    transitions: [
      { from: "unpaired", action: "pair", to: "pairing" },
      { from: "unpaired", action: "device-linked", to: "refused" },
      { from: "refused", action: "force", to: "forced" },
      { from: "forced", action: "start", to: "pairing" },
    ],
    implementedBy: [
      { module: "hub/src/onboard/pair.ts", exports: ["runPair"], note: "Refuses without --force and names the way out." },
      { module: "hub/src/onboard/onboard.ts", exports: ["loadOnboard"], note: "Finds the record of a link that happened once." },
      { module: "hub/src/linkstate.ts", exports: ["linkState", "PAIR_FORCE_COMMAND"], note: "The one decision and the command that repairs it." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The --force flag." },
    ],
    gaps: [],
  },
  {
    id: "onboard.migrate",
    entity: "account",
    title: "Migrate a legacy whatsapp-tui session",
    summary:
      "The user runs wa migrate to copy a legacy whatsapp-tui session into wa's own state directory. The copy is explicit, never automatic, refuses to overwrite an existing session unless --force is passed, and never touches the source files. --dry-run previews what would be copied.",
    status: "implemented",
    reason: "shipped",
    initial: "idle",
    states: [
      { id: "idle", description: "Nothing copied yet." },
      { id: "preview", description: "A dry run listed what would be copied." },
      { id: "refused", description: "A session is already there and --force was not passed." },
      { id: "copying", description: "Files are being copied." },
      { id: "copied", description: "The session was copied." },
      { id: "skipped", description: "Some files were skipped, with a reason each." },
      { id: "failed", description: "The copy failed." },
    ],
    actions: [
      { id: "dry-run", description: "wa migrate --dry-run." },
      { id: "copy", description: "wa migrate runs for real." },
      { id: "force", description: "The user passed --force." },
      { id: "finish", description: "The copy finished." },
      { id: "fail", description: "The copy failed." },
    ],
    transitions: [
      { from: "idle", action: "dry-run", to: "preview" },
      { from: "idle", action: "copy", to: "copying" },
      { from: "idle", action: "copy", to: "refused", guard: "session-exists" },
      { from: "refused", action: "force", to: "copying" },
      { from: "copying", action: "finish", to: "copied" },
      { from: "copying", action: "finish", to: "skipped", guard: "something-skipped" },
      { from: "copying", action: "fail", to: "failed" },
    ],
    implementedBy: [
      { module: "hub/src/onboard/migrate.ts", exports: ["migrateFromWhatsappTui", "formatMigrateResult"], note: "The copy and its report." },
      { module: "hub/src/onboard/onboard.ts", exports: ["legacySessionDbPath", "sessionDbPath"], note: "Source and target paths." },
    ],
    gaps: [],
  },
  {
    id: "onboard.import-nchat",
    entity: "account",
    title: "Import an nchat configuration",
    summary:
      "The user runs wa import nchat to adopt an nchat installation: its key bindings, its theme, its application settings and, with --adopt-session, its session. wa writes what it understood into its own config directory and reports what it could not map.",
    status: "implemented",
    reason: "shipped",
    initial: "idle",
    states: [
      { id: "idle", description: "Nothing imported yet." },
      { id: "preview", description: "A dry run listed what would be imported." },
      { id: "importing", description: "Files are being read and written." },
      { id: "imported", description: "The configuration was adopted." },
      { id: "partial", description: "Some settings were adopted and some were reported as unmapped." },
      { id: "failed", description: "The import failed." },
    ],
    actions: [
      { id: "dry-run", description: "wa import nchat --dry-run." },
      { id: "import", description: "wa import nchat runs for real." },
      { id: "adopt-session", description: "The user passed --adopt-session." },
      { id: "finish", description: "The import finished." },
      { id: "fail", description: "The import failed." },
    ],
    transitions: [
      { from: "idle", action: "dry-run", to: "preview" },
      { from: "idle", action: "import", to: "importing" },
      { from: "idle", action: "adopt-session", to: "importing", guard: "session-found" },
      { from: "importing", action: "finish", to: "imported" },
      { from: "importing", action: "finish", to: "partial", guard: "something-unmapped" },
      { from: "importing", action: "fail", to: "failed" },
    ],
    implementedBy: [
      { module: "hub/src/importers/nchat.ts", exports: ["importNchat", "detectSessions", "formatSummary"], note: "Reads nchat config and writes wa's own." },
      { module: "hub/src/tui/keymap.ts", exports: ["ACTIONS"], note: "Uses nchat's action names where an equivalent exists." },
    ],
    gaps: [],
  },
  {
    id: "onboard.warmup",
    entity: "account",
    title: "Read-only warmup after pairing",
    summary:
      "Right after a link, wa lets the user read but not send. The window is two days by default: that is wa's own deliberate default, not a WhatsApp rule, because a link that starts sending right away looks like a bot and puts the WhatsApp account at risk, and the window lets the link settle and lets the person read first. WA_WARMUP_DAYS changes how long the window lasts and 0 turns it off. Sending inside the window is refused with a message that says all of this.",
    status: "implemented",
    reason: "shipped",
    initial: "warming-up",
    states: [
      { id: "warming-up", description: "Inside the read-only window." },
      { id: "linked", description: "The window passed and sending is allowed by the warmup rule." },
      { id: "blocked", description: "A send was refused because of the warmup." },
    ],
    actions: [
      { id: "send-attempt", description: "A send was requested." },
      { id: "warmup-elapsed", description: "The window passed." },
    ],
    transitions: [
      { from: "warming-up", action: "send-attempt", to: "blocked" },
      { from: "blocked", action: "send-attempt", to: "blocked" },
      { from: "warming-up", action: "warmup-elapsed", to: "linked" },
      { from: "blocked", action: "warmup-elapsed", to: "linked" },
    ],
    implementedBy: [
      { module: "hub/src/onboard/warmup.ts", exports: ["warmupStatus", "warmupDays"], note: "Reads the pairing record and the window." },
      { module: "hub/src/daemon/sendguard.ts", exports: ["SendGuard"], note: "The warmup gate refuses sends." },
    ],
    gaps: [],
  },
  {
    id: "onboard.device-unlink",
    entity: "account",
    title: "Unlink the device",
    summary:
      "Unlinking the device from the phone is the user's job, not wa's. wa detects that WhatsApp logged the device out, reports it in wa status, wa doctor and the MCP status tool, and says what to do: unlink the device on the phone, then run wa pair --force again, because wa refuses to re-pair on its own when a device was linked on this install. The store file is not the evidence: every sidecar start creates it, so a fresh install has one and no device, and it pairs with plain wa pair. wa does not touch the session and does not re-pair on its own.",
    status: "partial",
    reason: "stability",
    initial: "linked",
    states: [
      { id: "linked", description: "The device is linked and usable." },
      { id: "logged-out", description: "WhatsApp logged the device out." },
      { id: "reported", description: "wa said so and told the user what to do." },
      { id: "unlinked", description: "The user unlinked the device on the phone." },
      { id: "re-paired", description: "The user ran wa pair again." },
    ],
    actions: [
      { id: "logout-detected", description: "The sidecar reported a logged-out device." },
      { id: "report", description: "wa showed the logout message." },
      { id: "unlink-manual", description: "The user unlinked on the phone." },
      { id: "re-pair", description: "The user ran wa pair." },
    ],
    transitions: [
      { from: "linked", action: "logout-detected", to: "logged-out" },
      { from: "logged-out", action: "report", to: "reported" },
      { from: "reported", action: "unlink-manual", to: "unlinked" },
      { from: "unlinked", action: "re-pair", to: "re-paired" },
      { from: "logged-out", action: "re-pair", to: "re-paired" },
    ],
    implementedBy: [
      { module: "hub/src/status.ts", exports: ["shapeStatus", "LOGGED_OUT_MESSAGE", "LOGGED_OUT_ACTION"], note: "The logout state and what to do about it." },
      { module: "hub/src/linkstate.ts", exports: ["linkState", "linkHint", "repairSentence"], note: "The one link state every surface shares." },
      { module: "hub/src/onboard/doctor.ts", exports: ["deviceCheck", "runDoctor"], note: "The device check in wa doctor." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "Reports logged_out in the status method." },
    ],
    gaps: [
      "wa cannot unlink the device itself: the sidecar protocol has no unlink method, so the step stays a manual action on the phone.",
      "wa cannot re-pair automatically after a logout, on purpose, so the re-pair step is a manual wa pair run.",
    ],
  },
]

const accountFlows: FlowDefinition[] = [
  {
    id: "account.create",
    entity: "account",
    title: "Create a profile",
    summary:
      "A user wants a second profile: an agent profile that may read one team chat and draft in it, or a second personal profile. wa account create writes it to the profiles file the hub reads, and restarts a running hub so it is enforced right away.",
    status: "implemented",
    reason: "shipped",
    initial: "unpaired",
    states: [
      { id: "unpaired", description: "The profile does not exist." },
      { id: "created", description: "The profile exists in the profiles file." },
      { id: "loaded", description: "The hub resolved the profile and enforces it." },
    ],
    actions: [
      { id: "create", description: "The user asks for a new profile." },
      { id: "write", description: "The profile is written to the profiles file." },
      { id: "restart", description: "The hub is restarted and picks the profile up." },
    ],
    transitions: [
      { from: "unpaired", action: "create", to: "created" },
      { from: "created", action: "write", to: "created" },
      { from: "created", action: "restart", to: "loaded" },
    ],
    implementedBy: [
      { module: "hub/src/cli/account.ts", exports: ["createAccountProfile", "writeProfiles", "buildProfile"], note: "Validates the capabilities, writes the profiles file atomically and keeps the shape the hub reads." },
      { module: "hub/src/cli/account-command.ts", exports: ["runAccountCommand", "capabilitiesFrom"], note: "The wa account create command." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "Dispatches wa account and the capability flags." },
    ],
    gaps: [],
  },
  {
    id: "account.list",
    entity: "account",
    title: "List profiles",
    summary:
      "The user wants to see which profiles exist and what each may do. wa account list asks the hub for the profiles and falls back to the configuration file when the hub will not serve the list, so the answer is there either way.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running with its profiles." },
      { id: "listed", description: "The profiles were returned." },
    ],
    actions: [
      { id: "list", description: "The client asks for the profiles." },
    ],
    transitions: [{ from: "linked", action: "list", to: "listed" }],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The profiles.list method of the hub API." },
      { module: "hub/src/daemon/main.ts", exports: ["loadProfiles"], note: "Reads the profiles file." },
      { module: "hub/src/cli/account.ts", exports: ["collectAccounts", "profilesFromFile"], note: "The accounts, with the hub as the source and the file as the fallback." },
      { module: "hub/src/cli/output.ts", exports: ["renderAccounts"], note: "Renders the accounts for a human." },
    ],
    gaps: [],
  },
  {
    id: "account.select",
    entity: "account",
    title: "Select the profile a client acts as",
    summary:
      "The user picks who they are for a run: wa --profile assistant, or the WA_PROFILE environment variable, or the profile a token was minted for. The hub resolves the profile, enforces its capabilities and aliases chat ids for agent profiles.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "selected", description: "A client is bound to a profile." },
      { id: "enforced", description: "Every request of that client is checked against the profile." },
    ],
    actions: [
      { id: "select", description: "A client presents a token or a --profile flag." },
      { id: "resolve", description: "The hub resolves the profile." },
    ],
    transitions: [
      { from: "linked", action: "select", to: "selected" },
      { from: "selected", action: "resolve", to: "enforced" },
    ],
    implementedBy: [
      { module: "hub/src/profile.ts", exports: ["resolveProfile", "matchesAny", "globToRegExp"], note: "Resolves the profile and its capability globs." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "Binds each client to a profile and enforces it." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The --profile flag." },
      { module: "hub/src/cli/account.ts", exports: ["resolveAccount", "writeDefaultAccount"], note: "One notion of the account a client acts as: the flag, then WA_PROFILE, then the selected account, then the human one." },
      { module: "hub/src/cli/account-command.ts", exports: ["runAccountCommand"], note: "The wa account select command." },
    ],
    gaps: [],
  },
  {
    id: "account.update",
    entity: "account",
    title: "Change what a profile may do",
    summary:
      "The user wants to widen or narrow a profile: another chat, a longer window, one more field, a draft permission. wa account update changes what was named and leaves the rest as it was, and restarts a running hub so it is enforced right away.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The profile is in force." },
      { id: "edited", description: "The profiles file was edited." },
      { id: "reloaded", description: "The hub picked the change up." },
    ],
    actions: [
      { id: "edit", description: "The user changes the profile." },
      { id: "write", description: "The profiles file is written." },
      { id: "restart", description: "The hub is restarted." },
    ],
    transitions: [
      { from: "linked", action: "edit", to: "edited" },
      { from: "edited", action: "write", to: "edited" },
      { from: "edited", action: "restart", to: "reloaded" },
    ],
    implementedBy: [
      { module: "hub/src/cli/account.ts", exports: ["updateAccountProfile", "applyCapabilities", "validateCapabilities"], note: "Applies the capabilities that were named and validates them before they are written." },
      { module: "hub/src/cli/account-command.ts", exports: ["runAccountCommand", "capabilitiesFrom"], note: "The wa account update command." },
    ],
    gaps: [],
  },
  {
    id: "account.delete",
    entity: "account",
    title: "Remove a profile",
    summary:
      "The user wants to retire a profile and the token that goes with it. wa account delete revokes the tokens of that profile first and only then removes the profile, so no credential outlives the profile it was minted for. The account in use is refused.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The profile exists." },
      { id: "removed", description: "The profile is gone from the profiles file." },
      { id: "token-revoked", description: "The tokens of that profile are revoked." },
    ],
    actions: [
      { id: "remove", description: "The user removes the profile." },
      { id: "revoke", description: "The tokens of that profile are revoked." },
    ],
    transitions: [
      { from: "linked", action: "remove", to: "removed" },
      { from: "removed", action: "revoke", to: "token-revoked" },
    ],
    implementedBy: [
      { module: "hub/src/cli/account.ts", exports: ["removeAccountProfile", "readAgentTokens"], note: "Removes the profile and reads the tokens that belong to it." },
      { module: "hub/src/cli/account-command.ts", exports: ["runAccountCommand"], note: "The wa account delete command: the tokens go first, and the account in use is refused." },
      { module: "hub/src/daemon/tokens.ts", exports: ["TokenStore"], note: "Revokes a token so it no longer resolves." },
    ],
    gaps: [],
  },
  {
    id: "account.status",
    entity: "account",
    title: "See the state of an account",
    summary:
      "The user wants to know where an account stands: unpaired, pairing, linked, warming-up or logged-out, next to the health of the connection. wa account status reports that for every account or for one, and the state comes from the hub.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The device is linked and a session exists." },
      { id: "reported", description: "The state of the accounts is on screen." },
    ],
    actions: [
      { id: "ask", description: "The client asks the hub for the state." },
      { id: "report", description: "The state is rendered." },
    ],
    transitions: [
      { from: "linked", action: "ask", to: "reported" },
      { from: "reported", action: "report", to: "reported" },
    ],
    implementedBy: [
      { module: "hub/src/cli/account.ts", exports: ["accountState", "deviceFacts", "collectAccounts"], note: "Maps the hub's health onto the states the flow model names." },
      { module: "hub/src/cli/account-command.ts", exports: ["runAccountCommand"], note: "The wa account status command." },
      { module: "hub/src/cli/output.ts", exports: ["renderAccountStatus"], note: "Renders the state and the health next to it." },
    ],
    gaps: [],
  },
  {
    id: "account.status-text",
    entity: "account",
    title: "The account's own status",
    summary:
      "WhatsApp accounts carry a status text, the short line about the person that friends see. wa reads and writes messages; it does not read or set that line, and the sidecar protocol has no method for it.",
    status: "not-implemented",
    reason: "community-use",
    initial: "linked",
    states: [
      { id: "linked", description: "The account is linked." },
      { id: "status-set", description: "The account status is known to WhatsApp." },
    ],
    actions: [
      { id: "read", description: "The user asks for the account status." },
      { id: "set", description: "The user writes the account status." },
    ],
    transitions: [
      { from: "linked", action: "read", to: "status-set" },
      { from: "linked", action: "set", to: "status-set" },
    ],
    implementedBy: [],
    gaps: [
      "The sidecar protocol has no method for the account status, so wa cannot read it.",
      "wa cannot set the account status either.",
    ],
  },
  {
    id: "account.token-lifecycle",
    entity: "account",
    title: "Mint and revoke the tokens that act for the user",
    summary:
      "A user runs wa token create --profile assistant to mint an agent token and hands it to an agent. The token is stored in tokens.json with mode 0600, is bound to its profile and can be revoked. wa token list shows the tokens that exist and wa token revoke takes one away, even while a client is presenting it. The human token cannot be revoked.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "minted", description: "A token exists for a profile." },
      { id: "in-use", description: "A client is presenting the token." },
      { id: "revoked", description: "The token was revoked and no longer resolves." },
    ],
    actions: [
      { id: "create", description: "wa token create, or the hub's token.create." },
      { id: "use", description: "A client presents the token." },
      { id: "revoke", description: "wa token revoke, which calls the hub's token.revoke." },
    ],
    transitions: [
      { from: "linked", action: "create", to: "minted" },
      { from: "minted", action: "use", to: "in-use" },
      { from: "in-use", action: "revoke", to: "revoked" },
      { from: "minted", action: "revoke", to: "revoked" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/tokens.ts", exports: ["TokenStore"], note: "Creates, resolves and revokes tokens, and keeps them at mode 0600." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa token create command." },
      { module: "hub/src/cli/account-command.ts", exports: ["runTokenCommand"], note: "The wa token list and wa token revoke commands." },
      { module: "hub/src/cli/account.ts", exports: ["readAgentTokens"], note: "Reads the tokens the daemon keeps, without their secrets." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The token.create and token.revoke methods of the hub API." },
    ],
    gaps: [],
  },
]

const dailyFlows: FlowDefinition[] = [
  {
    id: "daily.status",
    entity: "account",
    title: "Check the connection and what is allowed",
    summary:
      "The user runs wa status to see whether the session is connected, whether this client may send, which profile it acts as, and whether WhatsApp logged the device out. wa sidecar status answers the same for the sidecar itself, and the MCP wa_status tool answers it for an agent.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The user asks for the status." },
      { id: "reported", description: "The status is on screen." },
      { id: "logged-out", description: "The status says the device was logged out." },
    ],
    actions: [
      { id: "ask", description: "The client calls the status method." },
      { id: "report", description: "The status is rendered." },
    ],
    transitions: [
      { from: "linked", action: "ask", to: "reported" },
      { from: "reported", action: "report", to: "logged-out", guard: "device-logged-out" },
    ],
    implementedBy: [
      { module: "hub/src/status.ts", exports: ["shapeStatus"], note: "Shapes the status for a client." },
      { module: "hub/src/cli/output.ts", exports: ["renderStatus"], note: "Renders the status for a human." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa status command." },
      { module: "hub/src/cli/sidecar-restart.ts", exports: ["sidecarStatus"], note: "wa sidecar status." },
    ],
    gaps: [],
  },
  {
    id: "daily.chat-list",
    entity: "chat",
    title: "List the chats",
    summary:
      "The user runs wa chats to see what is there. The hub asks the sidecar for the directory, the sidecar answers with pinned chats first and then the newest ones, and the hub filters the list through the profile of the client. An agent sees aliased chat ids and no preview text unless its profile allows the text field.",
    status: "implemented",
    reason: "shipped",
    initial: "unknown",
    states: [
      { id: "unknown", description: "The directory was never fetched." },
      { id: "listed", description: "The chats are on screen." },
      { id: "filtered", description: "The list was filtered by the client profile." },
    ],
    actions: [
      { id: "ask", description: "The client calls the chats method." },
      { id: "filter", description: "The profile is applied to the list." },
    ],
    transitions: [
      { from: "unknown", action: "ask", to: "listed" },
      { from: "listed", action: "filter", to: "filtered" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The chats method and the directory cache." },
      { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Reads the chat list from the sidecar." },
      { module: "hub/src/profile.ts", exports: ["canRead"], note: "Filters the list by the profile." },
      { module: "hub/src/cli/output.ts", exports: ["renderChats"], note: "Renders the list for a human." },
    ],
    gaps: [],
  },
  {
    id: "daily.read",
    entity: "message",
    title: "Read a chat",
    summary:
      "The user runs wa read on a chat and gets the messages, oldest first, with paging through --before. A profile may limit which chats are readable, how far back the window reaches and which fields a message carries; an agent sees aliased ids and a projected message.",
    status: "implemented",
    reason: "shipped",
    initial: "unknown",
    states: [
      { id: "unknown", description: "Nothing read yet." },
      { id: "read", description: "The messages are on screen." },
      { id: "projected", description: "The messages were projected for an agent profile." },
      { id: "denied", description: "The profile may not read this chat." },
    ],
    actions: [
      { id: "read", description: "The client calls the read method." },
      { id: "project", description: "The profile is applied to every message." },
      { id: "deny", description: "The profile does not cover the chat." },
    ],
    transitions: [
      { from: "unknown", action: "read", to: "read" },
      { from: "read", action: "project", to: "projected" },
      { from: "unknown", action: "deny", to: "denied" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The read method." },
      { module: "hub/src/profile.ts", exports: ["canRead", "projectMessage", "parseWindow"], note: "The readable window and the projection." },
      { module: "hub/src/cli/output.ts", exports: ["renderMessages"], note: "Renders the messages for a human." },
    ],
    gaps: [],
  },
  {
    id: "daily.search",
    entity: "message",
    title: "Search the messages",
    summary:
      "The user runs wa search for a word or a phrase and gets the messages that contain every word, newest first, optionally inside one chat. The search goes through the same profile rules as reading.",
    status: "implemented",
    reason: "shipped",
    initial: "unknown",
    states: [
      { id: "unknown", description: "Nothing searched yet." },
      { id: "searched", description: "The hits are on screen." },
      { id: "denied", description: "The profile may not read the chat that was named." },
    ],
    actions: [
      { id: "search", description: "The client calls the search method." },
      { id: "deny", description: "The profile does not cover the chat that was named." },
    ],
    transitions: [
      { from: "unknown", action: "search", to: "searched" },
      { from: "unknown", action: "deny", to: "denied" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The search method." },
      { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Asks the sidecar to search." },
    ],
    gaps: [],
  },
  {
    id: "daily.send",
    entity: "message",
    title: "Send a message as the human",
    summary:
      "The user runs wa send, or types in the TUI composer, and the message goes out. Sending is human-only: a request from an agent token is refused. A send also has to pass the sidecar send switch, the warmup window and SendGuard, which spaces the messages out, caps them per minute, keeps quiet hours quiet and can hold a chat back to an allowlist.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The client may try to send." },
      { id: "allowed", description: "The human is allowed to send." },
      { id: "sent", description: "The message is out." },
      { id: "denied", description: "The send was refused." },
    ],
    actions: [
      { id: "send", description: "The client calls the send method." },
      { id: "check", description: "The policy is checked." },
      { id: "deliver", description: "The message reached WhatsApp." },
      { id: "refuse", description: "The policy refused the send." },
    ],
    transitions: [
      { from: "linked", action: "send", to: "allowed", guard: "human-client" },
      { from: "linked", action: "send", to: "denied", guard: "agent-client" },
      { from: "allowed", action: "check", to: "allowed" },
      { from: "allowed", action: "refuse", to: "denied" },
      { from: "allowed", action: "deliver", to: "sent" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The send method, and the human-only rule." },
      { module: "hub/src/daemon/sendguard.ts", exports: ["SendGuard", "DEFAULT_SEND_POLICY"], note: "Spacing, jitter, per-minute cap, quiet hours, allowlist." },
      { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Maps the send onto the sidecar." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa send command." },
    ],
    gaps: [],
  },
  {
    id: "daily.draft-put",
    entity: "message",
    title: "Put a draft in a chat",
    summary:
      "An agent writes a draft into a chat and a human reviews it later. The draft is stored with the chat, the agent that wrote it, the text and a revision, and it waits for a human. A profile may limit which chats may be drafted in.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "pending", description: "The draft is waiting for a human." },
      { id: "denied", description: "The profile may not draft in this chat." },
    ],
    actions: [
      { id: "put", description: "The client calls draft.put." },
      { id: "deny", description: "The profile does not allow drafting here." },
    ],
    transitions: [
      { from: "linked", action: "put", to: "pending" },
      { from: "linked", action: "deny", to: "denied" },
    ],
    implementedBy: [
      { module: "hub/src/drafts.ts", exports: ["DraftStore", "DraftDenied"], note: "Stores the drafts and enforces the profile." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The draft.put method." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa draft put command." },
    ],
    gaps: [],
  },
  {
    id: "daily.draft-list",
    entity: "message",
    title: "List the drafts waiting for review",
    summary:
      "The user runs wa draft list to see what is waiting, optionally for one chat. The list shows the chat, the agent, the text and whether a newer message has arrived since the draft was written, which makes the draft stale.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "listed", description: "The pending drafts are on screen." },
      { id: "stale-flagged", description: "A draft is marked stale because a newer message arrived." },
    ],
    actions: [
      { id: "list", description: "The client calls draft.list." },
      { id: "stale-check", description: "A newer message is compared with the draft." },
    ],
    transitions: [
      { from: "linked", action: "list", to: "listed" },
      { from: "listed", action: "stale-check", to: "stale-flagged" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The draft.list method." },
      { module: "hub/src/cli/output.ts", exports: ["renderDrafts"], note: "Renders the drafts for a human." },
      { module: "hub/src/tui/model.ts", exports: ["normalizeDraft"], note: "The draft shape the TUI draws." },
    ],
    gaps: [],
  },
  {
    id: "daily.draft-discard",
    entity: "message",
    title: "Throw a draft away",
    summary:
      "The user runs wa draft discard, or presses the discard key in the TUI, and the draft is dropped without being sent. A draft that was already sent cannot be discarded.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "discarded", description: "The draft is gone." },
      { id: "not-found", description: "There was no such draft." },
    ],
    actions: [
      { id: "discard", description: "The client calls draft.discard." },
    ],
    transitions: [
      { from: "linked", action: "discard", to: "discarded" },
      { from: "linked", action: "discard", to: "not-found", guard: "unknown-draft" },
    ],
    implementedBy: [
      { module: "hub/src/drafts.ts", exports: ["DraftStore"], note: "Drops the draft." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The draft.discard method." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa draft discard command." },
    ],
    gaps: [],
  },
  {
    id: "daily.draft-approve",
    entity: "message",
    title: "Review a draft and send it",
    summary:
      "A draft is only ever sent by a human. The user opens the draft in the TUI, edits the text if they want and approves it, and wa sends it through the same policy a normal send goes through. The draft can also have gone stale in the meantime, which is shown but does not block the approval.",
    status: "implemented",
    reason: "shipped",
    initial: "pending",
    states: [
      { id: "pending", description: "The draft is waiting for a human." },
      { id: "reviewing", description: "The human is reading it in the TUI." },
      { id: "approved", description: "The human approved it and it was sent." },
      { id: "sent", description: "The message reached WhatsApp." },
      { id: "stale", description: "A newer message arrived before the approval." },
    ],
    actions: [
      { id: "review", description: "The human opened the draft." },
      { id: "approve", description: "The human approved the draft." },
      { id: "deliver", description: "The message reached WhatsApp." },
      { id: "stale-check", description: "A newer message is compared with the draft." },
    ],
    transitions: [
      { from: "pending", action: "review", to: "reviewing" },
      { from: "reviewing", action: "stale-check", to: "stale" },
      { from: "reviewing", action: "approve", to: "approved" },
      { from: "approved", action: "deliver", to: "sent" },
      { from: "stale", action: "approve", to: "approved" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The draft.approve method, human-only." },
      { module: "hub/src/drafts.ts", exports: ["DraftStore"], note: "Marks the draft approved and records the history." },
      { module: "hub/src/tui/main.ts", exports: ["createTui"], note: "The review and approve keys in the TUI." },
    ],
    gaps: [],
  },
  {
    id: "daily.watch",
    entity: "message",
    title: "Watch the events as they happen",
    summary:
      "The user runs wa watch and gets one JSON object per line: every message, every mention, every reaction and the draft events, until they interrupt it. The TUI gets the same events over the same subscription.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "subscribed", description: "The client is subscribed to the events." },
      { id: "streaming", description: "Events are arriving." },
      { id: "dropped", description: "The connection dropped and is being retried." },
      { id: "stopped", description: "The user interrupted the watch." },
    ],
    actions: [
      { id: "subscribe", description: "The client subscribes." },
      { id: "event", description: "An event arrived." },
      { id: "drop", description: "The subscription dropped." },
      { id: "stop", description: "The user interrupted." },
    ],
    transitions: [
      { from: "linked", action: "subscribe", to: "subscribed" },
      { from: "subscribed", action: "event", to: "streaming" },
      { from: "streaming", action: "event", to: "streaming" },
      { from: "streaming", action: "drop", to: "dropped" },
      { from: "dropped", action: "subscribe", to: "subscribed" },
      { from: "streaming", action: "stop", to: "stopped" },
      { from: "subscribed", action: "stop", to: "stopped" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "The subscribe method and the event fan-out." },
      { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "The event connection with backoff." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa watch command." },
    ],
    gaps: [],
  },
  {
    id: "daily.tui-session",
    entity: "chat",
    title: "Work in the terminal UI",
    summary:
      "The user runs wa tui and gets the three-pane interface: the chat list, the transcript and the composer, with vim-like keys, mouse and trackpad scrolling, a help dialog and eight languages. The composer sends as the human, and the draft pane shows what an agent wrote.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The user started wa tui." },
      { id: "list", description: "The chat list has the focus." },
      { id: "thread", description: "A chat is open and the transcript has the focus." },
      { id: "composer", description: "The composer has the focus." },
      { id: "help", description: "The help dialog is open." },
      { id: "confirm", description: "A confirmation is waiting." },
    ],
    actions: [
      { id: "open", description: "The user opened a chat." },
      { id: "compose", description: "The user started typing." },
      { id: "send", description: "The user sent the message." },
      { id: "help", description: "The user asked for help." },
      { id: "confirm", description: "The user asked for a confirmation." },
    ],
    transitions: [
      { from: "linked", action: "open", to: "list" },
      { from: "list", action: "open", to: "thread" },
      { from: "thread", action: "compose", to: "composer" },
      { from: "composer", action: "send", to: "thread" },
      { from: "list", action: "help", to: "help" },
      { from: "thread", action: "help", to: "help" },
      { from: "composer", action: "help", to: "help" },
      { from: "help", action: "open", to: "list" },
      { from: "thread", action: "confirm", to: "confirm" },
      { from: "confirm", action: "open", to: "list" },
    ],
    implementedBy: [
      { module: "hub/src/tui/main.ts", exports: ["runTui", "createTui", "layoutFor"], note: "The TUI itself." },
      { module: "hub/src/tui/keymap.ts", exports: ["ACTIONS"], note: "The key bindings." },
      { module: "hub/src/tui/view.ts", exports: ["drawStatusBar", "transcriptRows"], note: "The drawing." },
      { module: "hub/src/tui/i18n/index.ts", note: "The translations." },
    ],
    gaps: [],
  },
  {
    id: "daily.tui-preview",
    entity: "chat",
    title: "Look at the TUI without a WhatsApp account",
    summary:
      "Someone who wants to see what the TUI looks like, or wants to work on it, runs the fixture preview. It serves a recorded chat to the real TUI in a browser, with no sidecar, no session and no network, so it can never touch a real account.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The preview server is not running." },
      { id: "serving", description: "The preview server serves the fixture." },
      { id: "viewing", description: "The TUI is open in a browser." },
    ],
    actions: [
      { id: "start", description: "The preview server starts." },
      { id: "view", description: "A browser loads the page." },
    ],
    transitions: [
      { from: "linked", action: "start", to: "serving" },
      { from: "serving", action: "view", to: "viewing" },
    ],
    implementedBy: [
      { module: "hub/scripts/tui-web.ts", note: "The preview server." },
      { module: "hub/test/tui/fixture.ts", exports: ["fixtureOptions"], note: "The recorded chat the preview serves." },
    ],
    gaps: [],
  },
]

const agentFlows: FlowDefinition[] = [
  {
    id: "agent.mcp",
    entity: "message",
    title: "Read and draft through the MCP server",
    summary:
      "The user points their agent at wa mcp over stdio. The server exposes read tools (wa_status, wa_chats, wa_read, wa_search, wa_refresh, wa_backfill), draft tools (wa_draft_put, wa_draft_list, wa_draft_discard) and the human's account and token tools. There is deliberately no send tool and no approve tool: the agent prepares, the human sends.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The MCP client started wa mcp." },
      { id: "handshaken", description: "The protocol handshake is done." },
      { id: "listed", description: "The tools are known to the client." },
      { id: "serving", description: "The client is calling the tools." },
    ],
    actions: [
      { id: "initialize", description: "The client sends initialize." },
      { id: "tools-list", description: "The client asks for the tools." },
      { id: "tools-call", description: "The client calls a tool." },
    ],
    transitions: [
      { from: "linked", action: "initialize", to: "handshaken" },
      { from: "handshaken", action: "tools-list", to: "listed" },
      { from: "listed", action: "tools-call", to: "serving" },
      { from: "serving", action: "tools-call", to: "serving" },
    ],
    implementedBy: [
      { module: "hub/src/cli/mcp.ts", exports: ["TOOLS", "serveStdio", "handleRequest", "runMcp"], note: "The MCP server and its tools." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa mcp command." },
    ],
    gaps: [],
  },
  {
    id: "agent.token",
    entity: "account",
    title: "Give an agent its own credential",
    summary:
      "An agent should not hold the human's token. The user mints a token for a profile, and that token carries the profile's capabilities: which chats, how far back, which fields, and no sending at all.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The hub is running." },
      { id: "minted", description: "A token exists for the agent profile." },
      { id: "in-use", description: "The agent is using it." },
      { id: "revoked", description: "The token was revoked." },
    ],
    actions: [
      { id: "mint", description: "wa token create --profile assistant." },
      { id: "use", description: "The agent presents the token." },
      { id: "revoke", description: "The token is revoked." },
    ],
    transitions: [
      { from: "linked", action: "mint", to: "minted" },
      { from: "minted", action: "use", to: "in-use" },
      { from: "in-use", action: "revoke", to: "revoked" },
      { from: "minted", action: "revoke", to: "revoked" },
    ],
    implementedBy: [
      { module: "hub/src/daemon/tokens.ts", exports: ["TokenStore"], note: "Mints and stores the token." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "Resolves the token to a profile and enforces it." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa token create command." },
    ],
    gaps: [],
  },
  {
    id: "agent.read-only-boundary",
    entity: "message",
    title: "Keep the agent out of the send path",
    summary:
      "An agent may read what its profile allows, draft into what its profile allows, and nothing else. Sending and approving are human-only in the hub, so the agent cannot reach them through the CLI, the MCP server or the hub API, and the chats it cannot see never leave the hub: they are aliased and projected instead.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The agent is connected with its token." },
      { id: "scoped", description: "Every request is checked against the profile." },
      { id: "read-only", description: "Sending and approving are refused." },
      { id: "aliased", description: "Chat ids and senders are aliased on the way out." },
    ],
    actions: [
      { id: "request", description: "The agent calls a method." },
      { id: "check", description: "The profile is checked." },
      { id: "deny-send", description: "A send was refused." },
      { id: "alias", description: "The answer is aliased and projected." },
    ],
    transitions: [
      { from: "linked", action: "request", to: "scoped" },
      { from: "scoped", action: "check", to: "scoped" },
      { from: "scoped", action: "alias", to: "aliased" },
      { from: "scoped", action: "deny-send", to: "read-only" },
    ],
    implementedBy: [
      { module: "hub/src/profile.ts", exports: ["canRead", "canDraft", "makeAliaser"], note: "The capability checks and the aliasing." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "Refuses send and approve for anything but a human client." },
      { module: "hub/src/cli/mcp.ts", exports: ["TOOLS"], note: "Exposes no send or approve tool." },
    ],
    gaps: [],
  },
]

const runtimeFlows: FlowDefinition[] = [
  {
    id: "runtime.hub-start",
    entity: "daemon",
    title: "Start the hub daemon",
    summary:
      "The user runs wa daemon start, or a command that needs the hub starts it on the way. The daemon binds a loopback port and publishes the endpoint and the transport token in a file at mode 0600 inside a 0700 directory, creates the human token on first start and keeps the session, the profiles and the drafts.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The daemon is not running." },
      { id: "starting", description: "The daemon process is starting." },
      { id: "listening", description: "The published endpoint accepts clients." },
      { id: "failed", description: "The daemon did not come up." },
    ],
    actions: [
      { id: "start", description: "wa daemon start, or an implicit start." },
      { id: "listen", description: "The endpoint is bound and published." },
      { id: "fail", description: "The daemon gave up." },
    ],
    transitions: [
      { from: "linked", action: "start", to: "starting" },
      { from: "starting", action: "listen", to: "listening" },
      { from: "starting", action: "fail", to: "failed" },
    ],
    implementedBy: [
      { module: "hub/src/cli/daemon.ts", exports: ["runDaemon", "startDetached", "ensureHub", "restartDaemon"], note: "Starts the daemon and waits for the endpoint. The same module also implements the restart verb, which starts a new daemon with the same helper." },
      { module: "hub/src/daemon/main.ts", exports: ["main"], note: "The daemon entry point." },
    ],
    gaps: [],
  },
  {
    id: "runtime.hub-stop",
    entity: "daemon",
    title: "Stop the hub daemon",
    summary:
      "The user runs wa daemon stop and the daemon exits, taking the sidecar it started with it. wa refuses to signal a process that is not its own daemon: the pid has to be a wa binary or the Node development entrypoint, so a stale pid file cannot make wa kill something else.",
    status: "implemented",
    reason: "shipped",
    initial: "listening",
    states: [
      { id: "listening", description: "The daemon is running." },
      { id: "verifying", description: "The pid file is being checked against the process." },
      { id: "stopping", description: "The stop signal was sent." },
      { id: "stopped", description: "The daemon is gone." },
      { id: "refused", description: "The pid was not a wa daemon, so nothing was signalled." },
    ],
    actions: [
      { id: "stop", description: "wa daemon stop." },
      { id: "verify-pid", description: "The pid file is checked against the process." },
      { id: "exit", description: "The daemon exited." },
    ],
    transitions: [
      { from: "listening", action: "stop", to: "verifying" },
      { from: "verifying", action: "verify-pid", to: "stopping", guard: "pid-is-wa" },
      { from: "verifying", action: "verify-pid", to: "refused", guard: "pid-not-wa" },
      { from: "stopping", action: "exit", to: "stopped" },
    ],
    implementedBy: [
      { module: "hub/src/cli/daemon.ts", exports: ["runDaemon", "stopOwnedDaemon", "processCommand", "processExecutable", "isWaDaemonArgv"], note: "Checks the pid before signalling anything. The stop path and the restart path share stopOwnedDaemon, so both refuse a pid that is not wa's own daemon." },
    ],
    gaps: [],
  },
  {
    id: "runtime.hub-status",
    entity: "daemon",
    title: "Ask whether the hub is running",
    summary:
      "The user runs wa daemon status to see whether the published endpoint answers and, if it does, where it lives and which pid serves it.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The status was asked for." },
      { id: "probing", description: "The endpoint is being probed." },
      { id: "running", description: "The endpoint answers." },
      { id: "stopped", description: "The endpoint does not answer." },
    ],
    actions: [
      { id: "status", description: "wa daemon status." },
      { id: "probe", description: "The endpoint is probed." },
    ],
    transitions: [
      { from: "linked", action: "status", to: "probing" },
      { from: "probing", action: "probe", to: "running" },
      { from: "probing", action: "probe", to: "stopped", guard: "endpoint-silent" },
    ],
    implementedBy: [
      { module: "hub/src/cli/daemon.ts", exports: ["runDaemon", "probe", "restartDaemon"], note: "Probes the endpoint. The same module also implements the restart verb, which reports the old pid, the new pid and how to check the result." },
    ],
    gaps: [],
  },
  {
    id: "runtime.daemon-restart",
    entity: "daemon",
    title: "Restart the hub daemon",
    summary:
      "The user runs wa daemon restart and wa stops the daemon it owns and starts a new one. The ownership evidence is the pid file plus the command line of that pid, so a pid wa cannot prove is its own daemon is never signalled: the command says so, prints how to stop it by hand, and starts no second daemon. When no daemon is running the restart is a start, not an error. The session, the token and the profile are not touched, and the command reports the old pid, the new pid and how to check the result.",
    status: "implemented",
    reason: "shipped",
    initial: "not-running",
    states: [
      { id: "not-running", description: "No daemon is running." },
      { id: "running", description: "The daemon is running." },
      { id: "verifying", description: "The pid file is being checked against the process." },
      { id: "refused", description: "The pid was not a wa daemon, so nothing was signalled and no new daemon was started." },
      { id: "stopping", description: "The stop signal was sent to the old daemon." },
      { id: "starting", description: "The new daemon process is starting." },
      { id: "failed", description: "The new daemon did not come up." },
    ],
    actions: [
      { id: "restart", description: "wa daemon restart." },
      { id: "verify-pid", description: "The pid file is checked against the process." },
      { id: "exit", description: "The old daemon exited." },
      { id: "probe", description: "The endpoint of the new daemon is probed." },
    ],
    transitions: [
      { from: "not-running", action: "restart", to: "starting" },
      { from: "running", action: "restart", to: "verifying" },
      { from: "verifying", action: "verify-pid", to: "stopping", guard: "pid-is-wa" },
      { from: "verifying", action: "verify-pid", to: "refused", guard: "pid-not-wa" },
      { from: "stopping", action: "exit", to: "starting" },
      { from: "starting", action: "probe", to: "running" },
      { from: "starting", action: "probe", to: "failed", guard: "endpoint-silent" },
    ],
    implementedBy: [
      { module: "hub/src/cli/daemon.ts", exports: ["restartDaemon", "stopOwnedDaemon", "startDetached", "runDaemon"], note: "The restart verb: it stops the daemon wa owns, starts a new one and reports both pids." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa daemon restart dispatch." },
    ],
    gaps: [],
  },
  {
    id: "runtime.sidecar-start",
    entity: "daemon",
    title: "Start the sidecar",
    summary:
      "The sidecar is the Go process that owns the WhatsApp connection. The hub starts one when it needs it, and wa sidecar start starts one on its own. The binary is extracted from the payload embedded in the wa binary and checksum-checked before it runs.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The sidecar is not running." },
      { id: "extracting", description: "The sidecar binary is written out of the payload." },
      { id: "starting", description: "The sidecar process is starting." },
      { id: "running", description: "The sidecar endpoint answers." },
      { id: "already-running", description: "Something was already serving the endpoint." },
    ],
    actions: [
      { id: "start", description: "wa sidecar start, or the hub starting one." },
      { id: "extract", description: "The payload is extracted and checked." },
      { id: "spawn", description: "The process is started." },
      { id: "probe", description: "The endpoint is probed." },
    ],
    transitions: [
      { from: "linked", action: "start", to: "extracting" },
      { from: "extracting", action: "extract", to: "starting" },
      { from: "starting", action: "spawn", to: "running" },
      { from: "starting", action: "probe", to: "already-running" },
      { from: "linked", action: "probe", to: "already-running" },
    ],
    implementedBy: [
      { module: "hub/src/sidecar/supervisor.ts", exports: ["spawnSidecar", "extractSidecar", "sidecarBinaryPath"], note: "Extracts and starts the sidecar." },
      { module: "hub/src/cli/sidecar.ts", exports: ["ensureSidecar", "startSidecar"], note: "The wa sidecar start command." },
    ],
    gaps: [],
  },
  {
    id: "runtime.sidecar-stop",
    entity: "daemon",
    title: "Stop the sidecar",
    summary:
      "The user runs wa sidecar stop and wa stops the sidecar it owns: the process in the pid file, and only when that process is a wa sidecar on our endpoint. A sidecar that belongs to another installation is reported and left alone, because wa never signals a process it did not start.",
    status: "partial",
    reason: "stability",
    initial: "running",
    states: [
      { id: "running", description: "The sidecar endpoint answers." },
      { id: "refused", description: "The stop was refused because the sidecar belongs to another installation." },
      { id: "stopped", description: "The sidecar is gone." },
    ],
    actions: [
      { id: "stop", description: "wa sidecar stop." },
      { id: "hub-stop", description: "The hub daemon is stopped." },
    ],
    transitions: [
      { from: "running", action: "stop", to: "stopped" },
      { from: "running", action: "stop", to: "refused", guard: "sidecar-not-ours" },
      { from: "running", action: "hub-stop", to: "stopped" },
    ],
    implementedBy: [
      { module: "hub/src/cli/sidecar.ts", exports: ["stopSidecar"], note: "Stops the sidecar in the pid file, and only that one." },
      { module: "hub/src/sidecar/supervisor.ts", exports: ["spawnSidecar"], note: "The handle the hub uses to stop the sidecar it started." },
    ],
    gaps: [
      "A sidecar wa did not start cannot be stopped by the command: the pid file has to name it and it has to serve our endpoint, otherwise wa reports it and leaves the process alone.",
    ],
  },
  {
    id: "runtime.sidecar-status",
    entity: "daemon",
    title: "Ask the sidecar how it is doing",
    summary:
      "The user runs wa sidecar status and gets the endpoint path, whether the sidecar is running, which process serves it and what the sidecar reports about itself. When the endpoint is busy the status says so rather than pretending.",
    status: "implemented",
    reason: "shipped",
    initial: "linked",
    states: [
      { id: "linked", description: "The status was asked for." },
      { id: "running", description: "The sidecar answers." },
      { id: "stopped", description: "The sidecar is not running." },
      { id: "busy", description: "The endpoint is busy with another client." },
    ],
    actions: [
      { id: "status", description: "wa sidecar status." },
      { id: "probe", description: "The endpoint is probed." },
      { id: "ask", description: "The sidecar is asked for its status." },
    ],
    transitions: [
      { from: "linked", action: "status", to: "stopped" },
      { from: "linked", action: "probe", to: "running" },
      { from: "running", action: "ask", to: "running" },
      { from: "running", action: "ask", to: "busy", guard: "endpoint-busy" },
    ],
    implementedBy: [
      { module: "hub/src/cli/sidecar-restart.ts", exports: ["sidecarStatus"], note: "The wa sidecar status command." },
      { module: "hub/src/adapters/wa-sidecar.ts", exports: ["WaSidecar"], note: "Asks the sidecar for its status." },
    ],
    gaps: [],
  },
  {
    id: "runtime.sidecar-restart",
    entity: "daemon",
    title: "Restart the sidecar",
    summary:
      "The user runs wa sidecar restart when the sidecar is wedged: wa stops the sidecar it owns, starts the binary again, asks the new process for its health on the endpoint, and puts the old binary back when the new one does not come up. A sidecar that belongs to another installation is reported and never signalled.",
    status: "partial",
    reason: "stability",
    initial: "running",
    states: [
      { id: "running", description: "The sidecar is running." },
      { id: "refused", description: "The restart was refused because the sidecar belongs to another installation." },
      { id: "stopping", description: "The sidecar is asked to stop." },
      { id: "stopped", description: "The sidecar is gone." },
      { id: "restarting", description: "A new sidecar is starting." },
      { id: "restarted", description: "The new sidecar answers." },
      { id: "failed", description: "The new sidecar did not come up." },
      { id: "restored", description: "The backed up binary is back in place." },
    ],
    actions: [
      { id: "restart", description: "wa sidecar restart." },
      { id: "stop", description: "The sidecar process is stopped." },
      { id: "start", description: "A sidecar process is started." },
      { id: "verify", description: "The new sidecar is asked for its health on the endpoint." },
      { id: "rollback", description: "The backed up binary is put back." },
    ],
    transitions: [
      { from: "running", action: "restart", to: "stopping" },
      { from: "running", action: "restart", to: "refused", guard: "sidecar-not-ours" },
      { from: "stopping", action: "stop", to: "stopped" },
      { from: "stopped", action: "start", to: "restarting" },
      { from: "restarting", action: "verify", to: "restarted" },
      { from: "restarting", action: "verify", to: "failed", guard: "verification-failed" },
      { from: "failed", action: "rollback", to: "restored" },
      { from: "restored", action: "start", to: "restarting" },
    ],
    implementedBy: [
      { module: "hub/src/cli/sidecar-restart.ts", exports: ["restartSidecar", "verify"], note: "Stop, start, verify and roll back." },
      { module: "hub/src/cli/main.ts", exports: ["run"], note: "The wa sidecar restart command." },
    ],
    gaps: [
      "A sidecar binary from before the health method can only be checked for connected or not, and the restart marks that result degraded; the sidecar in this repo answers the health method, so the verification knows which state it is in.",
      "The rollback has something to restore only when a different binary was installed; a restart with the same binary reports the failure and leaves the binary in place.",
    ],
  },
  {
    id: "runtime.logged-out-device",
    entity: "account",
    title: "Notice that the device was logged out",
    summary:
      "WhatsApp can log the device out on its own. wa notices: the status method reports logged_out, wa status and wa doctor say so, and both tell the user what to do about it. Nothing else happens by itself, because wa never re-pairs.",
    status: "partial",
    reason: "stability",
    initial: "linked",
    states: [
      { id: "linked", description: "The device is linked." },
      { id: "logged-out", description: "WhatsApp logged the device out." },
      { id: "reported", description: "wa told the user, in every surface that shows status." },
    ],
    actions: [
      { id: "poll-status", description: "A client asked for the status." },
      { id: "report", description: "The logout message was shown." },
    ],
    transitions: [
      { from: "linked", action: "poll-status", to: "logged-out", guard: "sidecar-says-logged-out" },
      { from: "logged-out", action: "report", to: "reported" },
    ],
    implementedBy: [
      { module: "hub/src/status.ts", exports: ["LOGGED_OUT_MESSAGE", "LOGGED_OUT_ACTION"], note: "The message and the way out." },
      { module: "hub/src/linkstate.ts", exports: ["linkState", "linkHint"], note: "The one link state every surface shares." },
      { module: "hub/src/daemon/daemon.ts", exports: ["Daemon"], note: "Reports logged_out in the status method." },
      { module: "hub/src/onboard/doctor.ts", exports: ["deviceCheck"], note: "The device check." },
      { module: "hub/src/cli/mcp.ts", exports: ["TOOLS"], note: "The wa_status tool reports it to an agent." },
    ],
    gaps: [
      "wa only reports the logout when a client asks for the status: nothing watches for it in the background.",
      "The recovery is a manual unlink on the phone plus a manual wa pair, because wa never re-pairs by itself.",
    ],
  },
]

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

export const registry: FlowRegistry = {
  version: REGISTRY_VERSION,
  entities: [accountEntity, chatEntity, messageEntity, daemonEntity],
  flows: [
    ...onboardingFlows,
    ...accountFlows,
    ...dailyFlows,
    ...agentFlows,
    ...runtimeFlows,
  ],
}

/** All flows, in registry order. */
export function allFlows(): readonly FlowDefinition[] {
  return registry.flows
}

/** The flow with this id, or undefined. */
export function flowById(id: string): FlowDefinition | undefined {
  return registry.flows.find((f) => f.id === id)
}

/** The flows of one entity. */
export function flowsOfEntity(entity: string): FlowDefinition[] {
  return registry.flows.filter((f) => f.entity === entity)
}

/** The flows with a given status. */
export function flowsWithStatus(status: string): FlowDefinition[] {
  return registry.flows.filter((f) => f.status === status)
}
