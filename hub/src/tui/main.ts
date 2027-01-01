// `wa tui`: a messaging-app TUI over the hub socket, built on tui components.
//
// Layout:
//   >= 64 cols: chat list | transcript over composer (one rule between transcript and composer)
//   >= 100 cols: the same with wider margins and gaps; a page wider than 176 is centered
//   <  64 cols: one pane at a time: the chat list, or the transcript with its composer
//   < 16 rows: compact (composer capped at 2 rows); < 10 rows: no status row; >= 30 rows: spacer rows
// See layoutFor for the breakpoints.
//
// Components: Listbox (chats), Input (filter), ScrollArea (transcript), Textarea (composer),
// Dialog (help, confirmations). Tab and Shift+Tab move the focus between the drawn panes (tui
// does it), Enter opens a chat, `i` enters the composer, Esc backs out one level.
//
// The controller is created with createTui(opts) and drawn with createTestApp in tests, or run
// in the terminal with runTui(opts).

import { statSync } from "node:fs"
import { type AppOptions, type Frame, type Key, type ListSource, type SplitSize, type StyleInput, Dialog, Input, Listbox, ScrollArea, Textarea, align, center, createInputHistory, createList, createListViewState, drawBox, inset, listSettle, mergeStyles, paint, runApp, split, text, truncate, widthOf, wrap } from "tui"
import { type I18n, type Translate, createI18n } from "./i18n/index.ts"
import { HubConnection, type ConnectionState, describeError } from "./connection.ts"
import { createNativeClipboard, currentEnvironment } from "./clipboard.ts"
import { type HubHealth, healthFromWire } from "../health.ts"
import { type HealthTone, healthLines } from "./health-view.ts"
import { accountLines } from "./accounts-view.ts"
import { type AccountRow, collectAccounts, resolveAccount, writeDefaultAccount } from "../cli/account.ts"
import { qrCells, qrMatrix } from "./qr.ts"
import { type Emoji, closedShortcode, emojiMatches, trailingQuery } from "./emoji.ts"
import { type ActionId, ACTIONS, buildKeymap, configPath as defaultConfigPath, loadKeyConfig, typesText } from "./keymap.ts"
import { type ChatListConfig, type ChatRow, type ChatSection, buildChatSections, chatRows, readChatListConfig, sectionIdOf, sectionTitle, sectionValue } from "./chatlist.ts"
import { type Command, type CommandCenterState, type CommandContext, type CommandSection, type CommandSpec, type ReplyTarget, commandCenterCommands, commandCenterSections, emptyCommandCenter } from "./commandcenter.ts"
import { CommandPalette } from "./commandpalette.ts"
import { type MruEntry, loadMru, mruIds, mruPath as defaultMruPath, mruRecord, saveMru } from "./mru.ts"
import { type Toast, type ToastQueue, type ToastTone, advanceToasts, drawToast, emptyToasts, pushToast } from "./toast.ts"
import {
  type ChatView,
  type DraftView,
  type MessageView,
  type QueueView,
  bool,
  filterChats,
  fmtTime,
  normalizeChat,
  normalizeDraft,
  normalizeMessage,
  normalizeQueue,
  num,
  rows,
  sortChats,
  str,
} from "./model.ts"
import {
  type CommunityView,
  type ContactView,
  type GroupView,
  type ParticipantView,
  normalizeCommunities,
  normalizeContacts,
  normalizeGroups,
  normalizeParticipants,
} from "./directory.ts"
import { buildTheme, noColorRequested, shadeOf, shadeOfColorFgBg } from "./theme.ts"
import { restyle } from "./style.ts"
import {
  FOCUS_MARK,
  copyLine,
  drawChatListRow,
  drawChatSectionSticky,
  drawFooter,
  focusStyle,
  drawRule,
  drawSeparator,
  drawStatusBar,
  drawTitle,
  drawTranscriptRows,
  transcriptRows,
  type TranscriptRow,
} from "./view.ts"

export interface RunTuiOptions {
  socket?: string
  token?: string
  profile?: string
  /** Chrome language (en, es). Falls back to WA_LANG, WA_LOCALE, the locale env, then en. */
  locale?: string | undefined
  /** Path to config.json with `{"keys": {...}}`; defaults to $XDG_CONFIG_HOME/wa/config.json. */
  configPath?: string
  /** Reconnect backoff in ms (default 500, doubling to 10s). */
  backoffMs?: number
  maxBackoffMs?: number
  timeoutMs?: number
  /** How often to ask the hub for client health, in ms (default 4000). */
  healthPollMs?: number
  /** How often to re-read the chat list and the open transcript, in ms (default 5000). */
  chatPollMs?: number
  /** How often to re-read the config file for key, list and locale changes, in ms (default 2000). */
  configPollMs?: number
  /** Where the command center's MRU list lives; defaults to `<stateDir>/tui-mru.json`. */
  mruPath?: string
  /** Extra clipboard writer next to the terminal's OSC 52 (the real run uses the platform tool: pbcopy, wl-copy, xclip, xsel, clip.exe). */
  nativeCopy?: (text: string) => void
  /** Test seam: called instead of runApp when set. */
  run?: (options: AppOptions) => void
  /** Internal hook wired by runTui so transcript keys can stop the terminal app. */
  quit?: () => void
}

/** The focus: the chat list, the transcript, or the composer. */
export type Pane = "list" | "thread" | "composer"

/** The directory pane: contacts, groups and communities. */
export type DirectoryTab = "contacts" | "groups" | "communities"

/** The transcript's ScrollArea handle, taken directly from tui's exported ScrollArea.Root. */
export type TranscriptScrollApi = Parameters<Parameters<typeof ScrollArea.Root>[2]>[0]["api"]
/** `filter` is the list's filter input; `confirm` and the rest are dialogs over everything. */
export type Mode = "normal" | "filter" | "confirm" | "delete" | "auth" | "health" | "accounts" | "commandCenter"

export interface SendState {
  status: "idle" | "pending" | "queued" | "failed"
  text: string
  queuedAt: number
  error: string
}

/** What the hub says about the WhatsApp link (`auth.state`). Not in the real hub yet: fixture only. */
export interface DeleteConfirmState {
  chat: string
  chatName: string
  ids: string[]
  /** The first line of the single-message preview, when there is one. */
  preview: string
  /** 0 is Delete for me; 1 is Delete for everyone. */
  index: number
  everyone: boolean
}

export interface AuthInfo {
  state: "linked" | "unlinked" | "pairing"
  mode: "qr" | "code"
  phone: string
  qr: string
  code: string
}

export interface AuthState {
  info: AuthInfo | null
  /** Asking to confirm a log out. */
  confirmLogout: boolean
  busy: boolean
}

/**
 * The transcript's cursor and selection. The cursor is always on a message (the newest, until it is
 * moved); Shift+Up/Down extends a range from `anchor`, `v` does the same with plain j/k (for
 * terminals that cannot tell Shift+arrow apart), and space marks single messages.
 */
export interface SelectState {
  /** The message id the cursor is on. */
  cursor: string
  /** The cursor follows the newest message while it is still on it. */
  follow: boolean
  /** One end of the range selection; "" when there is no range. */
  anchor: string
  /** Visual mode (`v`): plain moves extend the range instead of clearing it. */
  visual: boolean
  /** Messages marked one by one with space. */
  marked: string[]
  /** How many messages are selected; set each frame for the footer. */
  count: number
}

export interface TuiState {
  /** The chrome translator; message content and hub errors are never passed through it. */
  i18n: I18n
  mode: Mode
  pane: Pane
  chats: ChatView[]
  drafts: DraftView[]
  /** The open chat. */
  selectedChat: string
  /** The chat the list's cursor is on; Enter opens it. */
  highlighted: string
  filter: string
  select: SelectState
  /** The message the composer is answering; cleared on send, cancel or chat switch. */
  reply: ReplyTarget | null
  /** The delete confirmation currently open, or null. */
  deleteConfirm: DeleteConfirmState | null
  auth: AuthState
  /** The composer's `:shortcode` picker: the highlighted row, and a query the user dismissed. */
  emoji: { index: number; dismissed: string }
  /** The picker is showing; set each frame for the footer. */
  emojiOpen: boolean
  /** The last text put on the clipboard; the web rig shows it since there is no real clipboard. */
  lastCopied: string
  messages: Record<string, MessageView[]>
  /** What the transcript showed last frame, for tests and the footer. */
  transcript: { offset: number; total: number; rows: number; atEnd: boolean }
  loadingOlder: boolean
  hasMore: Record<string, boolean>
  composer: string
  send: SendState
  connection: ConnectionState
  connectionDetail: string
  hubConnected: boolean
  /** Client health from the hub's `health` method; null against a hub that has none. */
  health: HubHealth | null
  /** The accounts, as the hub (or the configuration file) has them. */
  accounts: AccountRow[]
  /** The account the accounts dialog has the cursor on. */
  accountsIndex: number
  /** Whether the account list came from the hub or from the configuration file. */
  accountsSource: "hub" | "config"
  /** The queued messages (outbox). */
  queue: QueueView[]
  canSend: boolean
  error: string
  notice: string
  now: number
  /** The directory: contacts, groups and communities. */
  directory: { tab: DirectoryTab; contacts: ContactView[]; groups: GroupView[]; communities: CommunityView[]; participants: ParticipantView[]; highlighted: string; loading: boolean }
  /** The directory pane is open instead of the chat list. */
  directoryTabOpen: boolean
  /** The command center: what is typed, and which command is highlighted. */
  commandCenter: CommandCenterState
  /** The toasts on screen: the one now, and the ones waiting for it. */
  toasts: ToastQueue
  /** The chat list layout configuration. */
  chatList: ChatListConfig
}

export interface TuiController {
  state: TuiState
  view: (frame: Frame) => void
  keys: (key: Key, quit: () => void) => boolean
  start: () => Promise<void>
  stop: () => void
  refresh: () => Promise<void>
  openChat: (chatId: string) => Promise<void>
  loadOlder: () => Promise<void>
  sendCurrent: () => Promise<void>
  approveDraft: () => Promise<void>
  discardDraft: () => Promise<void>
  markRead: () => Promise<void>
  nextUnread: () => void
  selectChat: (chatId: string) => void
}

type Box = { x: number; y: number; columns: number; rows: number }

/** Width tiers: one pane (narrow), two panes (normal), two panes with page margins (wide). */
export type WidthTier = "narrow" | "normal" | "wide"
/** Height tiers: tiny drops the status row, short is compact, tall adds breathing room. */
export type HeightTier = "tiny" | "short" | "regular" | "tall"

export interface Layout {
  columns: number
  rows: number
  width: WidthTier
  height: HeightTier
  /** The panes drawn now, in Tab order. */
  panes: Pane[]
  list: Box | null
  separator: Box | null
  /** The transcript and composer, drawn together. */
  main: Box | null
  /** Zero rows in the tiny tier, where the pane titles carry the chat name. */
  status: Box
  hints: Box
  /** Most rows the composer may grow to; compact in short terminals. */
  composerMax: number
}

/** Breakpoints, in terminal cells. */
export const WIDE_MIN = 64
export const WIDE_PAGE_MIN = 100
export const PAGE_MAX = 176
export const TINY_ROWS = 10
export const SHORT_ROWS = 16
export const TALL_ROWS = 30
const COMPOSER_MAX_ROWS = 6
const PAGE_STEP = 10

  /** The words that find a command in the command center, besides its label. */
const PALETTE_KEYWORDS: Partial<Record<string, string>> = {
  command_center: "command center commands",
  next_pane: "switch focus pane sidebar transcript composer",
  prev_pane: "switch focus pane sidebar transcript composer back",
  copy_msgs: "copy clipboard",
  copy_name: "copy name title",
  quit: "exit close",
  find: "filter search chats",
  next_chat: "chat conversation",
  prev_chat: "chat conversation",
  next_unread: "unread",
  top: "start end home first",
  bottom: "start end home last",
  prev_page: "page scroll up",
  next_page: "page scroll down",
  archive_chat: "archive",
  toggle_layout: "grouped flat layout",
  directory: "contacts groups communities",
  directory_tab: "tab",
  select_mode: "visual select",
  mark_msg: "select mark",
  mark_read: "read",
  mark_unread: "unread read",
  auto_compose: "compose write reply",
  discard_draft: "draft agent discard",
  delete_msg: "delete remove messages",
  reply_msg: "reply answer message",
  cancel_reply: "cancel reply",
  pin_chat: "pin unpin favorite chat",
  refresh_messages: "refresh fetch latest messages history whatsapp phone",
  backfill_messages: "backfill older history messages",
  auth: "login logout unlink link qr pair whatsapp sign out",
  health: "status diagnostics",
  accounts: "profile switch",
  sync: "sync chat settings app state pins archives read marks",
}

/** WhatsApp's delete-for-everyone window is not a wa promise; this is only the UX gate. */
const DELETE_EVERYONE_WINDOW_S = 60 * 60 * 2 - 10 * 60

function commandTargetMessages(context: CommandContext): MessageView[] {
  const ids = new Set(context.selectedIds)
  return context.messages.filter((message) => ids.has(message.id))
}

function replyTargetMessages(context: CommandContext): MessageView[] {
  const targets = commandTargetMessages(context)
  return targets.length === 1 && !targets[0]?.revoked && !(targets[0]?.id.startsWith("local-") ?? false) ? targets : []
}

function deletableMessages(context: CommandContext): MessageView[] {
  return commandTargetMessages(context).filter((message) => !message.revoked && !message.id.startsWith("local-"))
}

function deleteEveryonePossible(context: CommandContext): boolean {
  const targets = deletableMessages(context)
  if (targets.length === 0) return false
  const now = Math.floor(Date.now() / 1000)
  return targets.every((message) => message.fromMe && now - message.time <= DELETE_EVERYONE_WINDOW_S)
}

const hasChat = (context: CommandContext): context is CommandContext & { chat: ChatView } => context.chat !== null
const hasSection = (context: CommandContext): boolean => context.sectionId !== null
const hasMessageTarget = (context: CommandContext): boolean => commandTargetMessages(context).length > 0
const canReply = (context: CommandContext): boolean => context.pane === "thread" && context.draft === null && replyTargetMessages(context).length === 1
const canDelete = (context: CommandContext): boolean => context.pane === "thread" && context.connected && deletableMessages(context).length > 0

/**
 * The commands the command center offers, in the order it lists them.
 *
 * Every feature that lost its dedicated key lives here: the dialogs, the
 * chat and transcript commands, and the pane commands that still have keys
 * (their bindings show on the right of each row). `when` is the availability
 * predicate; a command that cannot run is not searchable either.
 */
const COMMAND_SPECS: CommandSpec[] = [
  { id: "next_pane", description: "Move to the next pane", actionId: "next_pane" },
  { id: "prev_pane", description: "Move to the previous pane" },
  { id: "find", description: "Filter the chat list" },
  { id: "next_chat", description: "Jump to the next chat" },
  { id: "prev_chat", description: "Jump to the previous chat" },
  { id: "next_unread", description: "Jump to the next unread chat" },
  { id: "top", description: "Top of the list or transcript" },
  { id: "bottom", description: "Bottom of the list or transcript" },
  { id: "prev_page", description: "Page up" },
  { id: "next_page", description: "Page down" },
  {
    id: "archive_chat",
    description: "Archive or unarchive this chat",
    when: (context) => hasChat(context) || hasSection(context),
    labelKey: (context) => (context.chat?.archived === true ? "unarchive_chat" : "archive_chat"),
    suggested: (context) => hasChat(context) && context.chat.unread > 0,
  },
  {
    id: "pin_chat",
    description: "Pin or unpin this chat",
    when: (context) => hasChat(context) && context.connected,
    labelKey: (context) => (context.chat?.pinned === true ? "unpin_chat" : "pin_chat"),
    keywords: "pin unpin favorite",
    suggested: (context) => hasChat(context) && context.chat.pinned !== true,
  },
  { id: "toggle_layout", description: "Flat or grouped chat list" },
  { id: "directory", description: "Contacts, groups and communities" },
  { id: "directory_tab", description: "Next directory tab", when: (context) => context.pane === "list" },
  { id: "select_mode", description: "Visual selection mode", when: (context) => context.pane === "thread" },
  { id: "mark_msg", description: "Mark a message", when: (context) => context.pane === "thread" && hasMessageTarget(context) },
  { id: "copy_msgs", description: "Copy the selection or message", actionId: "copy_msgs", when: (context) => context.pane === "thread" && hasMessageTarget(context) },
  { id: "copy_name", description: "Copy the chat name", actionId: "copy_name", when: (context) => context.pane !== "composer" },
  { id: "reply_msg", description: "Reply to the message", actionId: "reply_msg", when: canReply, suggested: canReply },
  { id: "delete_msg", description: "Delete the selected messages", actionId: "delete_msg", when: canDelete, suggested: canDelete },
  { id: "cancel_reply", description: "Cancel the reply", when: (context) => context.replyTarget !== null },
  { id: "mark_read", description: "Mark the chat read", when: hasChat },
  { id: "mark_unread", description: "Mark the chat unread", when: hasChat },
  { id: "auto_compose", description: "Focus the composer", when: hasChat },
  { id: "discard_draft", description: "Discard the agent draft", when: (context) => context.draft !== null },
  {
    id: "refresh_messages",
    description: "Fetch the latest messages from WhatsApp",
    when: (context) => context.connected,
    keywords: "refresh latest history phone",
  },
  {
    id: "backfill_messages",
    description: "Fetch older messages in this chat",
    when: (context) => context.connected && hasChat(context),
    keywords: "backfill older history",
  },
  { id: "auth", description: "Log in or out of WhatsApp" },
  { id: "health", description: "Client health and diagnostics" },
  { id: "accounts", description: "The accounts and the one you act as" },
  { id: "sync", description: "Sync chat settings with WhatsApp" },
  { id: "quit", description: "Quit", actionId: "quit" },
]

/**
 * The commands the Suggested section falls back to when the command memory
 * is short: the ones a user reaches for first.
 */
const CURATED_COMMANDS = ["next_pane", "find", "auto_compose"]

export function widthTier(columns: number): WidthTier {
  return columns < WIDE_MIN ? "narrow" : columns < WIDE_PAGE_MIN ? "normal" : "wide"
}

export function heightTier(rowsCount: number): HeightTier {
  return rowsCount < TINY_ROWS ? "tiny" : rowsCount < SHORT_ROWS ? "short" : rowsCount < TALL_ROWS ? "regular" : "tall"
}

/**
 * Splits the screen with `split` sizes instead of fixed arithmetic. The transcript side always
 * gets the grow share, so it dominates; the chat list is a percent-sized secondary pane with a
 * min and max. Below WIDE_MIN there is one pane at a time.
 */
export function layoutFor(columns: number, rowsCount: number, pane: Pane): Layout {
  const width = widthTier(columns)
  const height = heightTier(rowsCount)
  const screen: Box = { x: 0, y: 0, columns, rows: rowsCount }
  const statusRows = height === "tiny" ? 0 : 1
  const spacer = height === "tall" ? 1 : 0
  const [status, , body, , hints] = split(screen, "rows", [statusRows, spacer, { grow: 1 }, spacer, 1]) as [Box, Box, Box, Box, Box]
  const composerMax = height === "tiny" || height === "short" ? 2 : COMPOSER_MAX_ROWS
  const base = { columns, rows: rowsCount, width, height, status, hints, composerMax }
  if (width === "narrow") {
    if (pane === "list") {
      return { ...base, panes: ["list"], list: body, separator: null, main: null }
    }
    return { ...base, panes: ["thread", "composer"], list: null, separator: null, main: body }
  }
  // Page margins: one cell on normal screens, two on wide ones; a very wide page is centered.
  const margin = width === "wide" ? 2 : 1
  const page = align(inset(body, [0, margin]), { width: Math.min(PAGE_MAX, columns - margin * 2), horizontal: "center" })
  const sizes: SplitSize[] =
    width === "wide"
      ? [{ percent: 32, min: 30, max: 44 }, 1, { grow: 1 }]
      : [{ percent: 30, min: 22, max: 32 }, 1, { grow: 1 }]
  const [list, separator, main] = split(page, "columns", sizes, width === "wide" ? 2 : 1) as [Box, Box, Box]
  return { ...base, panes: ["list", "thread", "composer"], list, separator, main }
}

function emptySelect(): SelectState {
  return { cursor: "", follow: true, anchor: "", visual: false, marked: [], count: 0 }
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value))
}

/** The config file's mtime, or null when it is not there (yet). */
function fileStamp(path: string): number | null {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}
export function createTui(opts: RunTuiOptions = {}): TuiController {
  const configFile = opts.configPath ?? defaultConfigPath()
  let config = loadKeyConfig(configFile)
  let keymap = buildKeymap(config)
  let listConfig: ChatListConfig = readChatListConfig(config)
  let configStamp = fileStamp(configFile)
  const noColor = noColorRequested()
  let shadeOverride = process.env.COLORFGBG ?? ""
  let lastFrame: Frame | null = null
  let started = false
  let stopped = false
  const mruFile = opts.mruPath ?? defaultMruPath()
  let mruEntries: MruEntry[] = loadMru(mruFile)

  // The chrome language: the flag wins, then the config file's `locale`, then
  // the locale env vars inside createI18n. The config file is re-read on a
  // timer, so editing `locale` (or `keys`, or `list`) switches the app live.
  function explicitLocale(): string | undefined {
    const fromConfig = config.locale
    return opts.locale ?? (typeof fromConfig === "string" && fromConfig.trim() !== "" ? fromConfig : undefined)
  }

  const state: TuiState = {
    i18n: createI18n({ locale: explicitLocale() }),
    mode: "normal",
    pane: "list",
    chats: [],
    drafts: [],
    selectedChat: "",
    highlighted: "",
    filter: "",
    select: emptySelect(),
    reply: null,
    deleteConfirm: null,
    auth: { info: null, confirmLogout: false, busy: false },
    emoji: { index: 0, dismissed: "" },
    emojiOpen: false,
    lastCopied: "",
    messages: {},
    transcript: { offset: 0, total: 0, rows: 0, atEnd: true },
    loadingOlder: false,
    hasMore: {},
    composer: "",
    send: { status: "idle", text: "", queuedAt: 0, error: "" },
    connection: "connecting",
    connectionDetail: "",
    hubConnected: false,
    health: null,
    accounts: [],
    accountsIndex: 0,
    accountsSource: "config",
    queue: [],
    canSend: false,
    error: "",
    notice: "",
    now: nowSeconds(),
    directory: { tab: "groups", contacts: [], groups: [], communities: [], participants: [], highlighted: "", loading: false },
    directoryTabOpen: false,
    commandCenter: emptyCommandCenter(),
    toasts: emptyToasts(),
    chatList: listConfig,
  }

  // Every `t(...)` call goes through the state's current translator, so a
  // locale switch redraws the whole chrome in the new language.
  const t: Translate = (key, values) => state.i18n.t(key, values)

  /**
   * Re-reads the config file when its mtime moved: the keymap, the chat list
   * settings and the chrome language all follow the file without a restart.
   */
  function checkConfig(): void {
    const stamp = fileStamp(configFile)
    if (stamp === configStamp) return
    configStamp = stamp
    const next = loadKeyConfig(configFile)
    config = next
    keymap = buildKeymap(config)
    listConfig = readChatListConfig(config)
    state.chatList = listConfig
    state.i18n = createI18n({ locale: explicitLocale() })
    redraw()
  }

  const conn = new HubConnection({
    socket: opts.socket,
    token: opts.token,
    profile: opts.profile,
    timeoutMs: opts.timeoutMs,
    backoffMs: opts.backoffMs,
    maxBackoffMs: opts.maxBackoffMs,
    onEvent: (ev) => {
      handleEvent(ev)
      redraw()
    },
    onState: (connection, detail) => {
      state.connection = connection
      state.connectionDetail = detail
      if (connection !== "connected") {
        state.hubConnected = false
        state.health = null
      }
      redraw()
    },
    onReconnect: () => {
      void refresh()
    },
  })

  function redraw(): void {
    lastFrame?.redraw()
  }

  /**
   * Puts a toast on screen.
   *
   * A toast is a notice that takes a corner, not the whole width: the user sees
   * it without it covering what they were reading.
   */
  function toast(title: string, body: string, tone: ToastTone = "info"): void {
    state.toasts = pushToast(state.toasts, { title, body, tone }, Date.now())
    redraw()
  }

  function visibleChats(): ChatView[] {
    return filterChats(state.chats, state.filter)
  }

  function currentDraft(): DraftView | null {
    if (!state.selectedChat) return null
    for (const draft of state.drafts) {
      if (draft.chatId === state.selectedChat && (draft.state === "pending" || draft.stale)) return draft
    }
    return null
  }

  function syncDraftMarkers(): void {
    const pending = new Set<string>()
    for (const draft of state.drafts) {
      if (draft.state === "pending" || draft.stale) pending.add(draft.chatId)
    }
    for (const chat of state.chats) chat.hasDraft = pending.has(chat.id)
  }

  function syncComposerToChat(): void {
    const draft = currentDraft()
    state.composer = draft ? draft.text : ""
    composerReplaced = true
    composerHistory.reset()
    state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
  }

  /**
   * Keeps the list's cursor on a row that is visible: a chat or, in the grouped
   * layout, a section header — the Listbox navigates both, so a header value is
   * a valid highlight, not something to reset. Chats inside a folded section
   * are not rows, so they do not count either.
   */
  function ensureHighlight(): void {
    if (chatSource.has(state.highlighted)) return
    const selected = state.selectedChat
    state.highlighted = selected !== "" && chatSource.has(selected) ? selected : firstChatRowId()
  }

  /** The first chat row's id, or "" when the list has no chats. */
  function firstChatRowId(): string {
    for (const row of chatListRows()) {
      if (row.kind === "chat") return row.chat.id
    }
    return ""
  }

  /** The first chat id of a section, or null when the section is folded or empty. */
  function firstChatIdOfSection(sections: ChatSection[], sectionId: string): string | null {
    const section = sections.find((s) => s.id === sectionId)
    if (!section || section.collapsed || section.chats.length === 0) return null
    return section.chats[0].id
  }

  /** Where the focus should go on the next frame; set by anything that changes the pane. */
  let focusDirty = true
  let transcriptLines: TranscriptRow[] = []
  let scrollToEnd = true
  /** Set when the composer's text was replaced from outside, so the cursor goes to its end. */
  let composerReplaced = false
  let transcriptApi: TranscriptScrollApi | null = null
  let wrappedTranscriptApi: TranscriptScrollApi | null = null
  let lastColumns = 80
  let lastRows = 24

  /**
   * The messages this device sent, per chat, for the composer's Up/Down recall.
   * In memory only: it is a convenience for the session, not a record.
   */
  const sentHistory = new Map<string, string[]>()
  const HISTORY_CAP = 50

  function rememberSent(chatId: string, text: string): void {
    const list = sentHistory.get(chatId) ?? []
    if (text.trim() === "" || list[list.length - 1] === text) return
    list.push(text)
    if (list.length > HISTORY_CAP) list.splice(0, list.length - HISTORY_CAP)
    sentHistory.set(chatId, list)
  }

  /**
   * Shell-style recall for the composer: Up walks back through what was sent
   * to the open chat, Down walks forward. The Textarea only lets a plain
   * Up or Down through at the edge of its text, so `atEdge` is always true
   * here — the field already decided the key may leave it.
   */
  const composerHistory = createInputHistory({
    entries: () => sentHistory.get(state.selectedChat) ?? [],
    read: () => state.composer,
    write: (value) => {
      state.composer = value
      composerReplaced = true
      return true
    },
    atEdge: () => true,
  })

  /**
   * The onFocus of a pane's component: Tab, Shift+Tab and clicks move tui's focus, and the state
   * follows. The first frame's automatic focus is ignored: it lands before the chat list exists.
   */
  function focused(pane: Pane): (details: { reason: string }) => void {
    return (details) => {
      // "auto" is the first frame's focus landing before the list exists, and
      // "restore" is a dialog handing focus back when it closes: neither is
      // the user moving panes, and the state already names the pane the next
      // frame focuses. Letting a restore through would undo the pane a
      // command center command just chose (compose, filter).
      if (details.reason === "auto" || details.reason === "restore") return
      state.pane = pane
      focusDirty = false
      if (state.mode === "filter") state.mode = "normal"
      // tui moves the focus itself on Tab and clicks; the indicator must follow in the same turn.
      redraw()
    }
  }

  function setPane(pane: Pane): void {
    state.pane = pane
    if (state.mode === "filter") state.mode = "normal"
    focusDirty = true
  }

  function selectChat(chatId: string): void {
    if (!chatId) return
    state.select = emptySelect()
    state.reply = null
    state.deleteConfirm = null
    state.selectedChat = chatId
    const list = visibleChats()
    const index = list.findIndex((chat) => chat.id === chatId)
    if (index >= 0) state.highlighted = chatId
    scrollToEnd = true
    state.notice = ""
    state.error = ""
    syncComposerToChat()
    void loadMessages(chatId)
    redraw()
  }

  /**
   * Moves the list's cursor by `delta` chats; with `open`, opens the chat it
   * lands on. The walk follows the chats on screen: a folded section's chats
   * are skipped, and a highlighted section header counts as before the first.
   */
  function moveHighlight(delta: number, open: boolean): void {
    // The chat commands walk chats only: a section header is a cursor stop for
    // the arrows, not a chat the next/previous command should land on.
    const chats = chatSource.values().filter((value) => sectionIdOf(value) === null)
    if (chats.length === 0) return
    const at = Math.max(0, chats.indexOf(state.highlighted))
    const chat = chats[clamp(at + delta, 0, chats.length - 1)]
    if (!chat) return
    state.highlighted = chat
    if (open) selectChat(chat)
  }

  /** Asks the hub for client health. A hub without `health` leaves it null and the bar stays binary. */
  async function refreshHealth(): Promise<void> {
    try {
      const raw = await conn.call("health")
      if (stopped) return
      state.health = healthFromWire(raw)
    } catch {
      if (!stopped) state.health = null
    }
    redraw()
  }

  async function refresh(): Promise<void> {
    try {
      const [statusRaw, chatsRaw, draftsRaw, queueRaw] = await Promise.all([
        conn.call("status"),
        conn.call("chats", { limit: 200 }),
        conn.call("draft.list"),
        // The outbox. A hub without the queue method answers with an error,
        // which is not a reason to lose the rest of the refresh.
        conn.call("queue.list").catch(() => []),
      ])
      if (stopped) return
      const status = statusRaw && typeof statusRaw === "object" ? (statusRaw as Record<string, unknown>) : {}
      state.hubConnected = bool(status.connected)
      state.canSend = bool(status.send_allowed)
      void refreshHealth()
      const chats: ChatView[] = []
      for (const raw of rows(chatsRaw)) {
        const chat = normalizeChat(raw)
        if (chat) chats.push(chat)
      }
      state.chats = sortChats(chats)
      const drafts: DraftView[] = []
      for (const raw of rows(draftsRaw)) {
        const draft = normalizeDraft(raw)
        if (draft) drafts.push(draft)
      }
      state.drafts = drafts
      const queue: QueueView[] = []
      for (const raw of rows(queueRaw)) {
        const item = normalizeQueue(raw)
        if (item) queue.push(item)
      }
      state.queue = queue
      syncDraftMarkers()
      ensureHighlight()
      const list = visibleChats()
      if (!state.selectedChat || !state.chats.some((chat) => chat.id === state.selectedChat)) {
        const first = list[0]
        if (first) {
          state.selectedChat = first.id
          state.highlighted = first.id
          syncComposerToChat()
          await loadMessages(first.id)
        }
      } else {
        await loadMessages(state.selectedChat)
      }
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    // The directory is a separate concern: a hub that has no group directory
    // must not cost the chat list its refresh.
    void refreshDirectory()
    redraw()
  }

  /**
   * The chat list and the open transcript, re-read on a timer.
   *
   * The hub's live events carry the message itself, but not the state of the
   * conversation around it: the unread count, the archive flag and the name
   * of a group all live in the chat list the hub serves. A poll reads that
   * list and the open chat again, so the TUI shows the truth without the
   * user having to restart it. The poll never touches what the user is
   * doing: the cursor, the selection and the composer are left alone.
   */
  async function pollChats(): Promise<void> {
    try {
      const chatsRaw = await conn.call("chats", { limit: 200 })
      if (stopped) return
      const chats: ChatView[] = []
      for (const raw of rows(chatsRaw)) {
        const chat = normalizeChat(raw)
        if (chat) chats.push(chat)
      }
      state.chats = sortChats(chats)
      syncDraftMarkers()
      ensureHighlight()
      const viewId = viewChatId()
      if (viewId) await loadMessages(viewId)
    } catch {
      // A poll that fails is not an error the user has to see: the next one
      // tries again, and the live events still land.
    }
    redraw()
  }

  /**
   * The directory: the contacts, the groups and the communities.
   *
   * Every call is caught on its own: an older hub answers with an error for
   * the methods it does not have, and the directory is then empty rather
   * than the whole TUI broken.
   */
  async function refreshDirectory(): Promise<void> {
    state.directory.loading = true
    const [groupsRaw, contactsRaw, communitiesRaw] = await Promise.all([
      conn.call("groups", { limit: 100 }).catch(() => []),
      conn.call("contacts", { limit: 200 }).catch(() => []),
      conn.call("communities", { limit: 100 }).catch(() => []),
    ])
    if (stopped) return
    state.directory.contacts = normalizeContacts(contactsRaw)
    state.directory.groups = normalizeGroups(groupsRaw)
    state.directory.communities = normalizeCommunities(communitiesRaw)
    state.directory.loading = false
    redraw()
  }

  /**
   * The members of one group.
   *
   * The hub resolves the group by JID or by name, the same way a chat is
   * resolved, so the TUI passes the name it shows.
   */
  async function loadParticipants(group: string): Promise<void> {
    if (!group) {
      state.directory.participants = []
      return
    }
    try {
      const raw = await conn.call("group.participants", { group })
      if (stopped) return
      state.directory.participants = normalizeParticipants(raw)
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  async function loadMessages(chatId: string, before?: string): Promise<void> {
    const params: Record<string, unknown> = { chat: chatId, limit: 50 }
    if (before !== undefined) params.before = before
    try {
      const raw = await conn.call("read", params)
      if (stopped) return
      const incoming: MessageView[] = []
      for (const item of rows(raw)) {
        const msg = normalizeMessage(item)
        if (msg) incoming.push(msg)
      }
      incoming.sort((a, b) => a.time - b.time)
      const existing = state.messages[chatId] ?? []
    if (before !== undefined) {
        const seen = new Set(existing.map((msg) => msg.id))
        const older = incoming.filter((msg) => !seen.has(msg.id))
        state.messages[chatId] = [...older, ...existing]
        state.hasMore[chatId] = incoming.length >= 50
      } else {
        const seen = new Set(incoming.map((msg) => msg.id))
        // Keep what arrived while the read was in flight: local echoes and live events newer
        // than everything the read returned. A local echo the read now carries for real
        // (same text, from us) is dropped, so the sent message shows once.
        const newest = incoming.reduce((max, msg) => Math.max(max, msg.time), 0)
        const sentTexts = new Set(incoming.filter((msg) => msg.fromMe).map((msg) => msg.text))
        const extra = existing.filter(
          (msg) =>
            !seen.has(msg.id) &&
            ((msg.id.startsWith("local-") && !sentTexts.has(msg.text)) || msg.time > newest),
        )
        state.messages[chatId] = [...incoming, ...extra]
        state.hasMore[chatId] = incoming.length >= 50
      }
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  async function openChat(chatId: string): Promise<void> {
    selectChat(chatId)
    await loadMessages(chatId)
  }

  async function loadOlder(): Promise<void> {
    const chatId = viewChatId()
    if (!chatId || state.loadingOlder || state.hasMore[chatId] === false) return
    const list = state.messages[chatId] ?? []
    const first = list[0]
    if (!first || first.time <= 0) return
    state.loadingOlder = true
    redraw()
    await loadMessages(chatId, String(first.time))
    state.loadingOlder = false
    redraw()
  }

  function upsertChatFromMessage(msg: MessageView): void {
    const isGroup = msg.chat.endsWith("@g.us")
    const index = state.chats.findIndex((chat) => chat.id === msg.chat)
    if (index >= 0) {
      const chat = state.chats[index]
      if (!chat) return
      chat.lastTime = Math.max(chat.lastTime, msg.time)
      chat.preview = msg.text
      if (!msg.fromMe && msg.chat !== state.selectedChat) chat.unread += 1
      if (!msg.fromMe && msg.chat === state.selectedChat) chat.unread = 0
      state.chats = sortChats(state.chats)
    } else if (msg.chat) {
      state.chats = sortChats([
        ...state.chats,
        {
          id: msg.chat,
          name: msg.chatName || msg.chat,
          group: isGroup,
          unread: msg.fromMe || msg.chat === state.selectedChat ? 0 : 1,
          mentioned: false,
          pinned: false,
          archived: false,
          lastTime: msg.time,
          preview: msg.text,
          hasDraft: false,
          communityJid: "",
        },
      ])
    }
  }

  function handleEvent(ev: Record<string, unknown>): void {
    // The wire names the frame `event`; `type` is accepted too so a fixture
    // that predates the protocol spelling still drives the same path.
    const type = str(ev.event) || str(ev.type)
    if (type === "connection") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      state.hubConnected = bool(data.connected)
      void refreshHealth()
      return
    }
    if (type === "message" || type === "mention") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const msg = normalizeMessage(data.message ?? data)
      if (!msg) return
      upsertChatFromMessage(msg)
      const list = state.messages[msg.chat] ?? []
      if (!list.some((item) => item.id === msg.id)) {
        const next = [...list, msg]
        // A message we sent arrives with its real id; the composer's local
        // echo of the same text steps aside so the chat does not show both.
        state.messages[msg.chat] = msg.fromMe
          ? next.filter((item) => !(item.id.startsWith("local-") && item.text === msg.text))
          : next
      }
      if (msg.chat === state.selectedChat) {
        if (!msg.fromMe) {
          const chat = state.chats.find((item) => item.id === msg.chat)
          if (chat) chat.unread = 0
        }
        if (type === "mention") {
          const chat = state.chats.find((item) => item.id === msg.chat)
          if (chat) chat.mentioned = true
        }
      } else {
        // A new message in a chat the user is not viewing: show a toast.
        const otherChat = state.chats.find((c) => c.id === msg.chat)
        if (otherChat) {
          toast(t("notice.newMessage", { name: otherChat.name ?? otherChat.id }), msg.text ?? "", "info")
        }
      }
      return
    }
    if (type === "messages_deleted") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const chat = str(data.chat)
      const ids = Array.isArray(data.ids) ? data.ids.filter((id): id is string => typeof id === "string" && id !== "") : []
      const mode = data.mode === "everyone" ? "everyone" : "me"
      if (chat !== "" && ids.length > 0) applyDeletedLocally(chat, ids, mode)
      void pollChats()
      return
    }
    if (type === "chats") {
      // App state moved on WhatsApp's side (or a sync ran): the chat list is
      // the truth again, so re-read it. The open transcript follows through
      // pollChats like the timer does.
      void pollChats()
      return
    }
    if (type === "send.queued") {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const sendsIn = num(data.sendsIn !== undefined ? data.sendsIn : data.sends_in, 0)
      state.send = { status: "queued", text: state.composer, queuedAt: nowSeconds() + sendsIn, error: "" }
      state.notice = t("composer.queued", { seconds: sendsIn })
      return
    }
    if (type.startsWith("draft.")) {
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const draft = normalizeDraft(data.draft ?? data)
      if (!draft) return
      if (type === "draft.put") {
        const index = state.drafts.findIndex((item) => item.id === draft.id)
        if (index >= 0) state.drafts[index] = draft
        else state.drafts = [...state.drafts, draft]
        if (draft.chatId === state.selectedChat && state.pane !== "composer") {
          state.composer = draft.text
          composerReplaced = true
        }
      } else if (type === "draft.stale") {
        draft.stale = true
        const index = state.drafts.findIndex((item) => item.id === draft.id)
        if (index >= 0) state.drafts[index] = draft
        else state.drafts = [...state.drafts, draft]
      } else {
        state.drafts = state.drafts.filter((item) => item.id !== draft.id)
        if (draft.chatId === state.selectedChat && currentDraft() === null) {
          state.composer = ""
          }
      }
      syncDraftMarkers()
      return
    }
    if (type.startsWith("queue.")) {
      // The outbox changed. The queue is shared state, so the TUI follows it
      // without a refresh: the CLI may have queued something.
      const data = ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : ev
      const item = normalizeQueue(data.item ?? data)
      if (!item) return
      if (type === "queue.put") {
        const index = state.queue.findIndex((entry) => entry.id === item.id)
        if (index >= 0) state.queue[index] = item
        else state.queue = [...state.queue, item]
      } else if (type === "queue.cancelled") {
        state.queue = state.queue.filter((entry) => entry.id !== item.id)
      } else {
        const index = state.queue.findIndex((entry) => entry.id === item.id)
        if (index >= 0) state.queue[index] = item
      }
      return
    }
  }

  async function sendCurrent(): Promise<void> {
    const text = state.composer
    if (!text.trim() || !state.selectedChat) return
    const draft = currentDraft()
    if (draft && draft.stale) {
      state.error = t("composer.staleDraftDiscard")
      state.send = { status: "failed", text, queuedAt: 0, error: state.error }
      redraw()
      return
    }
    if (draft) {
      await approveDraft()
      return
    }
    const chatId = state.selectedChat
    const reply = state.reply?.chat === chatId ? state.reply : null
    state.send = { status: "pending", text, queuedAt: state.now, error: "" }
    state.error = ""
    state.notice = t("notice.sending")
    redraw()
    try {
      const result = await conn.call("send", { chat: chatId, text, ...(reply ? { replyTo: reply.messageId } : {}) })
      if (stopped) return
      if (result && typeof result === "object") {
        const r = result as Record<string, unknown>
        if (r.queued === true) {
          const sendsIn = num(r.sendsIn !== undefined ? r.sendsIn : r.sends_in, 0)
          state.send = { status: "queued", text, queuedAt: nowSeconds() + sendsIn, error: "" }
          state.reply = null
          state.notice = t("composer.queued", { seconds: sendsIn })
          redraw()
          return
        }
      }
      if (state.composer === text) {
        state.composer = ""
      }
      state.reply = null
      rememberSent(chatId, text)
      composerHistory.reset()
      state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
      state.notice = t("notice.sent")
      const local: MessageView = {
        id: `local-${state.now}-${text.length}`,
        chat: chatId,
        chatName: "",
        sender: "me",
        senderName: "Me",
        fromMe: true,
        text,
        time: nowSeconds(),
        replyTo: reply?.messageId ?? "",
        hasMedia: false,
        revoked: false,
      }
      const list = state.messages[chatId] ?? []
      state.messages[chatId] = [...list, local]
      scrollToEnd = true
      upsertChatFromMessage(local)
    } catch (err) {
      if (stopped) return
      const message = describeError(err)
      state.send = { status: "failed", text, queuedAt: 0, error: message }
      state.error = message
      state.notice = ""
    }
    redraw()
  }

  async function approveDraft(): Promise<void> {
    const draft = currentDraft()
    if (!draft || !state.selectedChat) return
    if (draft.stale) {
      state.error = t("composer.staleDraft")
      redraw()
      return
    }
    const text = state.composer
    state.send = { status: "pending", text, queuedAt: state.now, error: "" }
    state.notice = t("notice.approving")
    redraw()
    try {
      await conn.call("draft.approve", { id: draft.id, text })
      if (stopped) return
      state.drafts = state.drafts.filter((item) => item.id !== draft.id)
      syncDraftMarkers()
      if (state.composer === text) {
        state.composer = ""
      }
      rememberSent(draft.chatId, text)
      composerHistory.reset()
      state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
      state.notice = t("notice.approved")
    } catch (err) {
      if (stopped) return
      const message = describeError(err)
      state.send = { status: "failed", text, queuedAt: 0, error: message }
      state.error = message
      state.notice = ""
    }
    redraw()
  }

  async function discardDraft(): Promise<void> {
    const draft = currentDraft()
    if (!draft) return
    try {
      await conn.call("draft.discard", { id: draft.id })
      if (stopped) return
      state.drafts = state.drafts.filter((item) => item.id !== draft.id)
      syncDraftMarkers()
      if (state.selectedChat === draft.chatId) {
        state.composer = ""
      }
      state.notice = t("notice.discarded")
      state.error = ""
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  async function markRead(): Promise<void> {
    await setRead(true)
  }

  async function markUnread(): Promise<void> {
    await setRead(false)
  }

  /**
   * Marks the open chat read or unread.
   *
   * Unread is what the phone shows, so the flag goes out with the app state
   * and the phone sees it too. It does not take back a read receipt: the
   * sender still sees the blue ticks they already got.
   */
  async function setRead(read: boolean): Promise<void> {
    const chatId = state.selectedChat
    if (!chatId) return
    const chat = state.chats.find((item) => item.id === chatId)
    if (chat) {
      chat.unread = read ? 0 : 1
      if (read) chat.mentioned = false
    }
    redraw()
    try {
      await conn.call("mark_read", { chat: chatId, read })
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
  }

  /**
   * Forces a resync of the account's app state against WhatsApp: pins,
   * archives, read marks and the group directory are refetched, then the
   * chat list is re-read. The sidecar reports per-collection failures in
   * the result; the list refresh happens either way through the chats event.
   */
  async function syncNow(): Promise<void> {
    state.notice = t("notice.syncing")
    redraw()
    try {
      await conn.call("sync")
      await pollChats()
      if (!stopped) state.notice = t("notice.synced")
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  function nextUnread(): void {
    const list = visibleChats()
    if (list.length === 0) return
    for (let step = 1; step <= list.length; step++) {
      const at = Math.max(0, list.findIndex((chat) => chat.id === state.highlighted))
      const chat = list[(at + step) % list.length]
      if (chat && chat.unread > 0) {
        selectChat(chat.id)
        return
      }
    }
    state.notice = t("notice.noUnread")
  }


  /** The emoji suggestions for the shortcode being typed at the end of the composer, or []. */
  function emojiChoices(): Emoji[] {
    if (state.pane !== "composer" || state.mode !== "normal") return []
    const typing = trailingQuery(state.composer)
    if (!typing || typing.query.length < 2 || typing.query === state.emoji.dismissed) return []
    return emojiMatches(typing.query)
  }

  /** Replaces the `:query` being typed with the chosen emoji. */
  function completeEmoji(choice: Emoji): void {
    const typing = trailingQuery(state.composer)
    if (!typing) return
    state.composer = `${state.composer.slice(0, typing.start)}${choice.glyph}`
    composerReplaced = true
    state.emoji = { index: 0, dismissed: "" }
  }

  // --- WhatsApp link (login / logout) -------------------------------------------------------
  // Talks to `auth.state`, `auth.login` and `auth.logout`. Against a hub without them the dialog
  // never opens and a notice says so. Nothing here pairs by itself.

  let authTimer: ReturnType<typeof setTimeout> | null = null
  let healthTimer: ReturnType<typeof setInterval> | null = null
  let chatTimer: ReturnType<typeof setInterval> | null = null
  let configTimer: ReturnType<typeof setInterval> | null = null

  function parseAuth(raw: unknown): AuthInfo {
    const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
    const st = str(r.state)
    return {
      state: st === "linked" || st === "pairing" ? st : "unlinked",
      mode: str(r.mode) === "code" ? "code" : "qr",
      phone: str(r.phone),
      qr: str(r.qr),
      code: str(r.code),
    }
  }

  function stopAuthPoll(): void {
    if (authTimer) clearTimeout(authTimer)
    authTimer = null
  }

  async function authCall(method: string, params?: Record<string, unknown>): Promise<boolean> {
    state.auth.busy = true
    try {
      const raw = await conn.call(method, params)
      if (stopped) return false
      const was = state.auth.info?.state
      state.auth.info = parseAuth(raw)
      if (was === "pairing" && state.auth.info.state === "linked") {
        state.notice = t("notice.linked")
        void refresh()
      }
      return true
    } catch (err) {
      if (!stopped) state.notice = t("notice.authUnsupported")
      void err
      return false
    } finally {
      state.auth.busy = false
      redraw()
    }
  }

  function pollAuth(): void {
    stopAuthPoll()
    authTimer = setTimeout(async () => {
      if (state.mode !== "auth" || stopped) return
      await authCall("auth.state")
      pollAuth()
    }, 1500)
  }

  async function openAuth(): Promise<void> {
    if (!(await authCall("auth.state"))) return
    state.auth.confirmLogout = false
    state.mode = "auth"
    pollAuth()
    redraw()
  }

  async function openHealth(): Promise<void> {
    await refreshHealth()
    state.mode = "health"
    redraw()
  }

  function closeHealth(): void {
    if (state.mode === "health") state.mode = "normal"
    redraw()
  }

  // --- The command center ---------------------------------------------------------------

  /**
   * The commands the command center offers, with their localized labels.
   * Rebuilt on every draw: the keymap and the language follow the config
   * file, so the labels and the shortcut hints have to be read fresh.
   */
  /** The small snapshot every command's availability and label reads. */
  function commandContextNow(): CommandContext {
    const pane = state.pane === "list" || state.pane === "thread" || state.pane === "composer" ? state.pane : "other"
    const sectionId = pane === "list" ? sectionIdOf(state.highlighted) : null
    let chatId = ""
    if (pane === "list") {
      chatId = sectionId === null ? state.highlighted || state.selectedChat : ""
    } else {
      chatId = state.selectedChat
    }
    const chat = state.chats.find((item) => item.id === chatId) ?? null
    const selected = selectedIds()
    const hasSelection = state.select.anchor !== "" || state.select.marked.length > 0 || state.select.visual
    const selectedList = hasSelection ? [...selected] : state.select.cursor !== "" ? [state.select.cursor] : []
    return {
      pane,
      mode: state.mode,
      chat,
      sectionId,
      messages: openMessages(),
      cursorId: state.select.cursor,
      selectedIds: selectedList,
      selectionCount: selectedList.length,
      replyTarget: state.reply,
      draft: currentDraft(),
      connected: state.connection === "connected" && state.hubConnected,
      canSend: state.canSend,
    }
  }

  function commandItems(): Command[] {
    return commandCenterCommands(
      keymap,
      COMMAND_SPECS,
      commandContextNow(),
      (id) => t(`action.${id}`),
      (id) => PALETTE_KEYWORDS[id] ?? "",
    )
  }

  /** The sections the command center draws: Suggested, then Commands. */
  function commandCenterSectionsNow(): CommandSection[] {
    return commandCenterSections(commandItems(), state.commandCenter.query, mruIds(mruEntries, Date.now()), CURATED_COMMANDS)
  }

  /** The commands that match what the user has typed, sections flattened. */
  function commandCenterVisible(): Command[] {
    const out: Command[] = []
    for (const section of commandCenterSectionsNow()) out.push(...section.commands)
    return out
  }

  /** One drawable row of the command center: a section header or a command. */
  type PaletteRow = { kind: "header"; section: CommandSection } | { kind: "command"; command: Command; at: number }

  /**
   * The command center's rows in draw order. A command row's `at` is its
   * place in the flat command list — the value the cursor walks.
   */
  function paletteRowsNow(): PaletteRow[] {
    const rows: PaletteRow[] = []
    let at = 0
    for (const section of commandCenterSectionsNow()) {
      rows.push({ kind: "header", section })
      for (const command of section.commands) rows.push({ kind: "command", command, at: at++ })
    }
    return rows
  }

  /**
   * The command center's list as a behavior: the visible commands are the
   * items, a command's flat index is its value, and the section headers are
   * rows the keys skip — `rowIndexOf` maps a command to its visual row so the
   * settle scrolls the window the way the draw slices it. Typed letters are
   * the query, not a jump, so the typeahead stays off; the wheel moves the
   * cursor, the way the keys do.
   */
  const paletteList = createList({
    source: {
      rowCount: () => paletteRowsNow().length,
      values: () => {
        const values: string[] = []
        for (let index = 0; index < commandCenterVisible().length; index++) values.push(String(index))
        return values
      },
      has: (value) => {
        const at = Number(value)
        return Number.isInteger(at) && at >= 0 && at < commandCenterVisible().length
      },
      isDisabled: () => false,
      labelOf: () => "",
      rowIndexOf: (value) => {
        const at = Number(value)
        return paletteRowsNow().findIndex((row) => row.kind === "command" && row.at === at)
      },
    },
    highlighted: {
      get: () => String(state.commandCenter.index),
      set: (value) => {
        const at = Number.parseInt(value, 10)
        if (!Number.isInteger(at) || at < 0) return false
        state.commandCenter.index = at
        return true
      },
    },
    typeahead: () => null,
    spaceSelects: () => false,
    loop: () => false,
    wheelAsArrows: () => true,
    onEnter: () => {
      runCommandCenter()
      return true
    },
  })

  /** Opens the command center, with an empty query. */
  function openCommandCenter(): void {
    state.commandCenter = emptyCommandCenter()
    state.mode = "commandCenter"
    redraw()
  }

  function closeCommandCenter(): void {
    if (state.mode === "commandCenter") state.mode = "normal"
    state.commandCenter = emptyCommandCenter()
    redraw()
  }

  /**
   * Where the command center drew its list, for the mouse: the panel's rect,
   * the list's origin, and the flat command index of every shown row (-1 for
   * a section header). Set on every draw while the dialog is open.
   */
  let commandCenterHit: {
    panel: { x: number; y: number; columns: number; rows: number }
    listY: number
    shown: number[]
    page: number
  } | null = null

  /** A page of the command center's list: the rows it shows at once. */
  function commandCenterPage(): number {
    return commandCenterHit?.page ?? 10
  }

  /**
   * The mouse over the command center: the wheel moves the cursor like the
   * arrow keys do, a click on a command row moves the cursor to it, a click
   * outside the panel closes the dialog. Every other mouse event is
   * swallowed while it is open.
   */
  function commandCenterMouse(key: Key): boolean {
    const mouse = key.mouse
    if (mouse === undefined) return true
    const hit = commandCenterHit
    if (hit === null) return true
    const inside =
      mouse.x >= hit.panel.x && mouse.x < hit.panel.x + hit.panel.columns &&
      mouse.y >= hit.panel.y && mouse.y < hit.panel.y + hit.panel.rows
    if ((mouse.action === "scroll-up" || mouse.action === "scroll-down") && inside) {
      paletteList.wheel(key, hit.page, hit.page)
      return true
    }
    if (mouse.action === "press" && mouse.button === "left") {
      if (!inside) {
        closeCommandCenter()
        return true
      }
      const row = mouse.y - hit.listY
      const at = row >= 0 && row < hit.shown.length ? hit.shown[row] : -1
      if (at !== undefined && at >= 0) state.commandCenter.index = at
    }
    return true
  }

  /**
   * The commands that only live in the command center: the features that lost
   * their dedicated keys. Each runs what its old keybinding ran.
   */
  const paletteRunners: Record<string, () => void> = {
    prev_pane: () => {
      const order = layoutFor(lastColumns, lastRows, state.pane).panes
      const at = Math.max(0, order.indexOf(state.pane))
      const prev = order[(at + order.length - 1) % order.length]
      if (prev) setPane(prev)
    },
    find: () => {
      setPane("list")
      state.mode = "filter"
      focusDirty = true
    },
    next_chat: () => moveHighlight(1, true),
    prev_chat: () => moveHighlight(-1, true),
    next_unread: () => nextUnread(),
    top: () => {
      if (state.pane === "list") {
        const first = visibleChats()[0]
        if (first) state.highlighted = first.id
      } else {
        const first = openMessages()[0]
        if (first) {
          state.select.cursor = first.id
          state.select.follow = false
          if (!state.select.visual) state.select.anchor = ""
        }
        transcriptApi?.scrollToStart()
        void loadOlder()
      }
    },
    bottom: () => {
      if (state.pane === "list") {
        const list = visibleChats()
        const last = list[list.length - 1]
        if (last) state.highlighted = last.id
      } else {
        state.select.follow = true
        if (!state.select.visual) state.select.anchor = ""
        ensureCursor()
        transcriptApi?.scrollToEnd()
      }
    },
    prev_page: () => {
      if (state.pane === "list") moveHighlight(-PAGE_STEP, false)
      else pageCursor(-1, false)
    },
    next_page: () => {
      if (state.pane === "list") moveHighlight(PAGE_STEP, false)
      else pageCursor(1, false)
    },
    archive_chat: () => void archiveCurrent(),
    toggle_layout: () => toggleLayout(),
    directory: () => {
      state.directoryTabOpen = !state.directoryTabOpen
      if (state.directoryTabOpen) void refreshDirectory()
    },
    directory_tab: () => {
      if (state.directoryTabOpen) {
        const tabs: DirectoryTab[] = ["contacts", "groups", "communities"]
        const at = tabs.indexOf(state.directory.tab)
        state.directory.tab = tabs[(at + 1) % tabs.length] ?? "groups"
        state.directory.highlighted = ""
      }
    },
    select_mode: () => {
      if (state.pane === "list") state.notice = t("notice.selectFirst")
      else toggleVisual()
    },
    mark_msg: () => {
      if (state.pane !== "list") markCursor()
    },
    mark_read: () => void markRead(),
    mark_unread: () => void markUnread(),
    auto_compose: () => {
      if (!state.selectedChat) openHighlighted()
      if (state.selectedChat) setPane("composer")
    },
    discard_draft: () => {
      if (currentDraft()) state.mode = "confirm"
      else state.notice = t("notice.noAgentDraft")
    },
    delete_msg: () => {
      if (state.pane === "thread") openDeleteConfirm()
      else state.notice = t("notice.selectFirst")
    },
    pin_chat: () => void pinCurrent(),
    cancel_reply: () => cancelReply(),
    refresh_messages: () => void refreshMessages(),
    backfill_messages: () => void backfillMessages(),
    auth: () => void openAuth(),
    health: () => void openHealth(),
    accounts: () => void openAccounts(),
    sync: () => void syncNow(),
  }

  /** Runs the command under the command center's cursor. */
  function runCommandCenter(): void {
    const visible = commandCenterVisible()
    const chosen = visible[clamp(state.commandCenter.index, 0, Math.max(0, visible.length - 1))]
    if (!chosen) {
      closeCommandCenter()
      return
    }
    closeCommandCenter()
    // The command joins the memory, most recent first, for the Suggested section.
    mruEntries = mruRecord(mruEntries, chosen.action, Date.now())
    saveMru(mruEntries, mruFile)
    const runner = paletteRunners[chosen.action]
    if (runner) runner()
    else if (chosen.actionId !== undefined) runAction(chosen.actionId, () => opts.quit?.())
  }

  /**
   * Opens the accounts dialog: the accounts on this machine, what they may do
   * and the one this client acts as. The list comes from the hub when it will
   * serve it and from the configuration file when it will not; the state of the
   * device always comes from the hub.
   */
  async function openAccounts(): Promise<void> {
    state.mode = "accounts"
    try {
      const collected = await collectAccounts(conn, { current: resolveAccount(opts.profile) })
      if (stopped) return
      state.accounts = collected.accounts
      state.accountsSource = collected.source
      const current = collected.accounts.findIndex((a) => a.current)
      state.accountsIndex = current >= 0 ? current : 0
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  function closeAccounts(): void {
    if (state.mode === "accounts") state.mode = "normal"
    redraw()
  }

  /** Moves the cursor of the accounts dialog. */
  function moveAccount(delta: number): void {
    if (state.accounts.length === 0) return
    state.accountsIndex = clamp(state.accountsIndex + delta, 0, state.accounts.length - 1)
  }

  /**
   * Makes the account under the cursor the one clients act as. It is the same
   * choice `wa account select` makes, so the terminal and the agents act as
   * the same account.
   */
  function switchAccount(): void {
    const account = state.accounts[state.accountsIndex]
    if (!account) return
    try {
      writeDefaultAccount(account.name)
      for (const row of state.accounts) row.current = row.name === account.name
      state.notice = t("accounts.switched", { account: account.name })
    } catch (err) {
      state.error = describeError(err)
    }
    redraw()
  }

  function closeAuth(): void {
    stopAuthPoll()
    state.auth.confirmLogout = false
    if (state.mode === "auth") state.mode = "normal"
    redraw()
  }

  async function authLogin(mode: "qr" | "code"): Promise<void> {
    if (state.auth.info?.state === "linked") return
    await authCall("auth.login", { mode })
  }

  async function authLogout(): Promise<void> {
    state.auth.confirmLogout = false
    if (await authCall("auth.logout")) {
      state.hubConnected = false
      state.notice = t("notice.loggedOut")
    }
  }

  function copyText(value: string): void {
    state.lastCopied = value
    lastFrame?.copy(value)
    opts.nativeCopy?.(value)
  }

  function openMessages(): MessageView[] {
    return state.messages[viewChatId()] ?? []
  }

  /** Keeps the cursor on a message of the open chat: the newest one until the user moves it. */
  function ensureCursor(): void {
    const list = openMessages()
    const last = list[list.length - 1]
    if (!last) {
      if (state.select.cursor !== "") state.select = emptySelect()
      return
    }
    if (state.select.follow || !list.some((msg) => msg.id === state.select.cursor)) {
      state.select.cursor = last.id
      state.select.follow = true
    }
  }

  /** The ids of every selected message: the range from the anchor to the cursor, and the marked ones. */
  function selectedIds(): Set<string> {
    const list = openMessages()
    const ids = new Set(state.select.marked)
    if (state.select.anchor !== "") {
      const a = list.findIndex((msg) => msg.id === state.select.anchor)
      const c = list.findIndex((msg) => msg.id === state.select.cursor)
      if (a >= 0 && c >= 0) for (let i = Math.min(a, c); i <= Math.max(a, c); i++) ids.add(list[i]!.id)
    }
    return ids
  }

  function clearSelection(): void {
    state.select.anchor = ""
    state.select.visual = false
    state.select.marked = []
  }

  /** Esc, copying and chat switches all end here. */
  function hasSelection(): boolean {
    return state.select.anchor !== "" || state.select.marked.length > 0 || state.select.visual
  }

  /** Moves the cursor `delta` messages; `extend` grows the range from where the cursor was. */
  function moveCursor(delta: number, extend: boolean): void {
    ensureCursor()
    const list = openMessages()
    const at = list.findIndex((msg) => msg.id === state.select.cursor)
    if (at < 0) return
    const to = clamp(at + delta, 0, list.length - 1)
    if (to === at && delta < 0) void loadOlder()
    const next = list[to]
    if (!next) return
    if (extend || state.select.visual) {
      if (state.select.anchor === "") state.select.anchor = state.select.cursor
    } else state.select.anchor = ""
    state.select.cursor = next.id
    state.select.follow = to === list.length - 1
    scrollCursorIntoView()
  }

  function scrollCursorIntoView(): void {
    const api = transcriptApi
    if (!api) return
    const first = transcriptLines.findIndex((row) => row.msgId === state.select.cursor)
    let last = first
    transcriptLines.forEach((row, index) => {
      if (row.msgId === state.select.cursor) last = index
    })
    if (first < 0) return
    const view = Math.max(1, state.transcript.rows)
    const offset = api.offset()
    if (first < offset) api.scrollTo(first)
    else if (last > offset + view - 1) api.scrollTo(last - view + 1)
  }

  function markCursor(): void {
    ensureCursor()
    const marked = new Set(state.select.marked)
    if (marked.has(state.select.cursor)) marked.delete(state.select.cursor)
    else marked.add(state.select.cursor)
    state.select.marked = [...marked]
  }

  /** `v`: starts or ends visual mode, where j/k extend the range from the current message. */
  function toggleVisual(): void {
    ensureCursor()
    if (state.select.cursor === "") {
      state.notice = t("notice.noMessages")
      return
    }
    if (state.select.visual) clearSelection()
    else {
      state.select.visual = true
      state.select.anchor = state.select.cursor
    }
  }

  /** The selected messages, or the one under the cursor when none is selected, oldest first, as text. */
  function copySelection(): void {
    ensureCursor()
    const ids = selectedIds()
    if (ids.size === 0 && state.select.cursor !== "") ids.add(state.select.cursor)
    const chosen = openMessages().filter((msg) => ids.has(msg.id))
    if (chosen.length === 0) {
      state.notice = t("notice.noMessages")
      return
    }
    copyText(chosen.map((msg) => copyLine(msg, t)).join("\n"))
    clearSelection()
    state.notice = t("notice.copied", { count: chosen.length })
  }

  /** Message ids the reply and delete commands may act on, oldest first. */
  function actionTargetIds(): string[] {
    ensureCursor()
    const context = commandContextNow()
    const ids = new Set(context.selectedIds)
    return openMessages()
      .filter((message) => ids.has(message.id) && !message.revoked && !message.id.startsWith("local-"))
      .map((message) => message.id)
  }

  function replyTargetMessage(): MessageView | null {
    const ids = actionTargetIds()
    if (ids.length !== 1) return null
    return openMessages().find((message) => message.id === ids[0]) ?? null
  }

  function startReply(): void {
    const message = replyTargetMessage()
    if (!message) {
      state.notice = t("notice.noReplyTarget")
      return
    }
    const chatId = viewChatId()
    const preview = (message.revoked ? t("transcript.deleted") : message.text).replace(/\s+/g, " ").trim()
    state.reply = {
      chat: chatId,
      messageId: message.id,
      senderName: message.fromMe ? t("transcript.you") : message.senderName || message.sender,
      preview: preview === "" && message.hasMedia ? t("transcript.media") : preview,
    }
    clearSelection()
    setPane("composer")
    state.notice = ""
  }

  function cancelReply(): void {
    state.reply = null
    state.notice = t("notice.replyCancelled")
    redraw()
  }

  function openDeleteConfirm(): void {
    const ids = actionTargetIds()
    if (ids.length === 0) {
      state.notice = t("notice.noDeleteTarget")
      return
    }
    const chatId = viewChatId()
    const chat = state.chats.find((item) => item.id === chatId)
    const messages = openMessages().filter((message) => ids.includes(message.id))
    const single = messages.length === 1 ? messages[0] : null
    const preview = single === null ? "" : (single.revoked ? t("transcript.deleted") : single.text).replace(/\s+/g, " ").trim()
    const now = Math.floor(Date.now() / 1000)
    const everyone = messages.every((message) => message.fromMe && now - message.time <= DELETE_EVERYONE_WINDOW_S)
    state.deleteConfirm = {
      chat: chatId,
      chatName: chat?.name ?? chatId,
      ids,
      preview,
      index: 0,
      everyone,
    }
    state.mode = "delete"
    redraw()
  }

  function closeDeleteConfirm(): void {
    state.mode = "normal"
    state.deleteConfirm = null
    redraw()
  }

  function deleteConfirmMode(): "me" | "everyone" {
    const confirm = state.deleteConfirm
    return confirm !== null && confirm.everyone && confirm.index === 1 ? "everyone" : "me"
  }

  function moveDeleteConfirm(delta: number): void {
    const confirm = state.deleteConfirm
    if (!confirm) return
    if (!confirm.everyone) {
      confirm.index = 0
      return
    }
    confirm.index = (confirm.index + (delta > 0 ? 1 : -1) + 2) % 2
  }

  function deleteConfirmTargets(): MessageView[] {
    const confirm = state.deleteConfirm
    if (!confirm) return []
    return (state.messages[confirm.chat] ?? []).filter((message) => confirm.ids.includes(message.id))
  }

  function applyDeletedLocally(chatId: string, ids: string[], mode: "me" | "everyone"): void {
    const idSet = new Set(ids)
    if (mode === "me") {
      state.messages[chatId] = (state.messages[chatId] ?? []).filter((message) => !idSet.has(message.id))
    } else {
      state.messages[chatId] = (state.messages[chatId] ?? []).map((message) =>
        idSet.has(message.id) ? { ...message, revoked: true, hasMedia: false } : message,
      )
    }
    const selected = new Set(state.select.marked)
    for (const id of ids) selected.delete(id)
    state.select.marked = [...selected]
    if (idSet.has(state.select.cursor)) {
      const remaining = state.messages[chatId] ?? []
      state.select.cursor = remaining[remaining.length - 1]?.id ?? ""
      state.select.follow = true
    }
    clearSelection()
  }

  async function confirmDelete(mode: "me" | "everyone"): Promise<void> {
    const confirm = state.deleteConfirm
    if (!confirm) return
    state.mode = "normal"
    state.deleteConfirm = null
    state.notice = t("notice.deleting")
    redraw()
    try {
      const result = await conn.call("delete_messages", { chat: confirm.chat, ids: confirm.ids, mode })
      if (stopped) return
      const rawDeleted = result && typeof result === "object"
        ? (result as Record<string, unknown>).deleted
        : undefined
      const deleted = Array.isArray(rawDeleted) ? rawDeleted.filter((id): id is string => typeof id === "string") : undefined
      const failed = result && typeof result === "object" && Array.isArray((result as Record<string, unknown>).failed)
        ? ((result as Record<string, unknown>).failed as unknown[]).length
        : 0
      const ids = deleted ?? confirm.ids
      applyDeletedLocally(confirm.chat, ids, mode)
      void pollChats()
      if (ids.length === 0) {
        state.notice = t("notice.deleteFailed")
      } else if (failed > 0) {
        state.notice = t("notice.deletePartial", { deleted: ids.length, failed })
      } else {
        state.notice = t(mode === "me" ? "notice.deletedForMe" : "notice.deletedForEveryone", { count: ids.length })
      }
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  /** The chat the list cursor names; a highlighted section header names the open chat instead. */
  function cursorChatId(): string {
    const id = state.pane === "list" ? state.highlighted || state.selectedChat : state.selectedChat
    return sectionIdOf(id) === null ? id : state.selectedChat
  }

  /**
   * The chat the transcript shows. While the list has the focus the cursor's
   * chat is only a preview: it is not the open chat, so nothing about it is
   * marked read — wa never sends a read receipt on a view anyway. Anywhere
   * else the transcript keeps showing the open chat.
   */
  function viewChatId(): string {
    if (state.pane !== "list" || state.mode !== "normal") return state.selectedChat
    const id = state.highlighted
    if (id === "") return state.selectedChat
    const sectionId = sectionIdOf(id)
    if (sectionId !== null) {
      return firstChatIdOfSection(chatSections(), sectionId) ?? state.selectedChat
    }
    return chatSource.has(id) ? id : state.selectedChat
  }

  /** The chat the transcript was last asked to preview; "" before the first draw. */
  let previewChat = ""
  /** Chats already asked for a preview read, so an empty chat is not re-read every frame. */
  const previewAsked = new Set<string>()

  /**
   * Follows the viewed chat: a switch jumps the transcript to the newest
   * message, and a chat never read gets its first page. Live events keep a
   * previewed chat current on their own; the chat poll refreshes it too.
   */
  function syncPreview(viewId: string): void {
    if (viewId === previewChat) return
    previewChat = viewId
    scrollToEnd = true
    if (viewId === "" || viewId === state.selectedChat) return
    if ((state.messages[viewId]?.length ?? 0) > 0 || previewAsked.has(viewId)) return
    previewAsked.add(viewId)
    void loadMessages(viewId)
  }

  function copyChatName(): void {
    if (state.pane === "composer") return
    const chat = state.chats.find((item) => item.id === cursorChatId())
    if (!chat) return
    copyText(chat.name)
    state.notice = t("notice.copiedName")
  }

  /**
   * Archives the chat under the cursor, or unarchives it when it is already
   * archived. On a section header it acts on every chat of the section — a
   * community header archives the community's chats — flipping them all one
   * way: archived chats unarchive, anything else archives.
   */
  async function archiveCurrent(): Promise<void> {
    const sectionId = sectionIdOf(state.highlighted)
    let chats: ChatView[]
    if (sectionId !== null) {
      chats = chatSections().find((section) => section.id === sectionId)?.chats ?? []
    } else {
      const chat = state.chats.find((item) => item.id === cursorChatId())
      chats = chat ? [chat] : []
    }
    if (chats.length === 0) {
      state.notice = t("notice.noChatSelected")
      return
    }
    const archive = !chats.every((chat) => chat.archived)
    try {
      for (const chat of chats) {
        await conn.call("archive", { chat: chat.id, archive })
        if (stopped) return
        chat.archived = archive
      }
      if (!stopped) {
        state.notice = t(archive ? "notice.archived" : "notice.unarchived")
        ensureHighlight()
      }
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  /** Pins or unpins the chat the command center resolved, then re-sorts the list. */
  async function pinCurrent(): Promise<void> {
    const context = commandContextNow()
    const chat = context.chat
    if (!chat) {
      state.notice = t("notice.noChatSelected")
      return
    }
    const pinned = !chat.pinned
    try {
      await conn.call("pin_chat", { chat: chat.id, pinned })
      if (stopped) return
      chat.pinned = pinned
      state.chats = sortChats(state.chats)
      ensureHighlight()
      state.notice = t(pinned ? "notice.chatPinned" : "notice.chatUnpinned")
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  /**
   * Asks WhatsApp's primary phone for the newest messages. The call is
   * fire-and-forget here: the phone answers asynchronously and the chats
   * event or the next poll brings the imported rows in.
   */
  async function refreshMessages(): Promise<void> {
    state.notice = t("notice.refreshing")
    redraw()
    try {
      const result = await conn.call("refresh", { wait: false })
      if (stopped) return
      const stateName = result && typeof result === "object" ? str((result as Record<string, unknown>).state) : ""
      state.notice = stateName === "cooldown" || stateName === "in_flight"
        ? t(`notice.refresh.${stateName}`)
        : t("notice.refreshRequested")
      void pollChats()
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  /** Asks the phone for a page of messages older than this chat's local anchor. */
  async function backfillMessages(): Promise<void> {
    const chat = commandContextNow().chat
    if (!chat) {
      state.notice = t("notice.noChatSelected")
      return
    }
    state.notice = t("notice.backfilling")
    redraw()
    try {
      const result = await conn.call("backfill", { chat: chat.id, wait: false })
      if (stopped) return
      const stateName = result && typeof result === "object" ? str((result as Record<string, unknown>).state) : ""
      state.notice = stateName === "cooldown" || stateName === "in_flight"
        ? t(`notice.refresh.${stateName}`)
        : t("notice.backfillRequested")
      void pollChats()
    } catch (err) {
      if (!stopped) state.error = describeError(err)
    }
    redraw()
  }

  function openHighlighted(): void {
    ensureHighlight()
    let chat = visibleChats().find((item) => item.id === state.highlighted)
    if (!chat) {
      // A highlighted section header opens its first chat.
      const sectionId = sectionIdOf(state.highlighted)
      const firstId = sectionId === null ? null : firstChatIdOfSection(chatSections(), sectionId)
      chat = firstId === null ? undefined : visibleChats().find((item) => item.id === firstId)
    }
    if (!chat) return
    selectChat(chat.id)
    setPane("thread")
  }

  /** Switches the chat list between flat and grouped. */
  function toggleLayout(): void {
    const layout = state.chatList.layout === "flat" ? "grouped" : "flat"
    state.chatList = { ...state.chatList, layout }
    ensureHighlight()
    redraw()
  }

  /** Pages the cursor: about as many messages as the transcript shows. */
  function pageCursor(direction: 1 | -1, extend: boolean): void {
    const visible = new Set<string>()
    for (let i = state.transcript.offset; i < state.transcript.offset + state.transcript.rows; i++) {
      const id = transcriptLines[i]?.msgId
      if (id !== undefined) visible.add(id)
    }
    moveCursor(direction * Math.max(1, visible.size - 1), extend)
  }

  function runAction(action: ActionId, quit: () => void): boolean {
    const inList = state.pane === "list"
    switch (action) {
      case "quit":
        quit()
        return true
      case "down":
        if (inList) moveHighlight(1, false)
        else moveCursor(1, false)
        return true
      case "up":
        if (inList) moveHighlight(-1, false)
        else moveCursor(-1, false)
        return true
      case "extend_down":
      case "extend_up":
        if (inList) moveHighlight(action === "extend_down" ? 1 : -1, false)
        else moveCursor(action === "extend_down" ? 1 : -1, true)
        return true
      case "next_pane": {
        const order = layoutFor(lastColumns, lastRows, state.pane).panes
        const at = Math.max(0, order.indexOf(state.pane))
        const next = order[(at + 1) % order.length]
        if (next) setPane(next)
        return true
      }
      case "open":
        if (inList) openHighlighted()
        return true
      case "command_center":
        openCommandCenter()
        return true
      case "find":
        setPane("list")
        state.mode = "filter"
        focusDirty = true
        return true
      case "copy_msgs":
        if (inList) state.notice = t("notice.selectFirst")
        else copySelection()
        return true
      case "copy_name":
        copyChatName()
        return true
      case "send_msg":
        void sendCurrent()
        return true
      case "reply_msg":
        if (state.pane === "thread") startReply()
        else state.notice = t("notice.selectFirst")
        return true
      case "delete_msg":
        if (state.pane === "thread") openDeleteConfirm()
        else state.notice = t("notice.selectFirst")
        return true
      case "leave_insert":
        setPane("thread")
        return true
      default:
        return false
    }
  }

  /** Esc: back out one level. Composer to transcript, transcript to list, then the filter. */
  function back(): boolean {
    if (state.mode === "filter") {
      state.filter = ""
      setPane("list")
      ensureHighlight()
      return true
    }
    if (state.pane === "composer") setPane("thread")
    else if (state.pane === "thread") {
      if (hasSelection()) clearSelection()
      else setPane("list")
    }
    else if (state.filter !== "") {
      state.filter = ""
      ensureHighlight()
    }
    return true
  }

  /**
   * Every key the app handles may have moved the pane, the cursor or a mode; the frame is redrawn
   * so the focus indicator and footer never lag a keypress behind.
   */
  function keys(key: Key, quit: () => void): boolean {
    const handled = handleKey(key, quit)
    if (handled) redraw()
    return handled
  }

  function handleKey(key: Key, quit: () => void): boolean {
    if (key.name === "reply") {
      const answer = key.text
      if (answer.startsWith("11;") || answer.includes(";")) {
        shadeOverride = answer
        return true
      }
      return false
    }
    // The mouse belongs to the components: they focus, pick and scroll on their own.
    // The command center's list is drawn by hand, so it takes its own mouse first.
    if (key.mouse) {
      if (state.mode === "commandCenter") return commandCenterMouse(key)
      return false
    }
    if (key.event === "release") return false
    // Dialogs take their keys first; anything left over is swallowed so it cannot reach the panes.
    if (state.mode === "confirm" || state.mode === "delete" || state.mode === "auth" || state.mode === "health" || state.mode === "accounts") return true
    if (state.mode === "commandCenter") return commandCenterKeys(key)
    if (state.mode === "filter") {
      if (key.name === "escape") return back()
      if (key.name === "up" || key.name === "down") {
        moveHighlight(key.name === "up" ? -1 : 1, false)
        return true
      }
      return false
    }
    if (state.pane === "composer") {
      const choices = emojiChoices()
      if (choices.length > 0) {
        const at = clamp(state.emoji.index, 0, choices.length - 1)
        if (key.name === "down" || (key.ctrl && key.base === "n")) {
          state.emoji.index = (at + 1) % choices.length
          return true
        }
        if (key.name === "up" || (key.ctrl && key.base === "p")) {
          state.emoji.index = (at + choices.length - 1) % choices.length
          return true
        }
        if (key.name === "enter") {
          const choice = choices[at]
          if (choice) completeEmoji(choice)
          return true
        }
        if (key.name === "escape") {
          state.emoji.dismissed = trailingQuery(state.composer)?.query ?? ""
          return true
        }
      }
      // Up at the top of the text and Down at the bottom recall what was sent.
      if (composerHistory.keys(key)) return true
      // The command center opens from the composer too: it is the way to every
      // command, and a draft must not trap the user in the pane.
      if (keymap.action(key, "normal") === "command_center") {
        openCommandCenter()
        return true
      }
      if (key.name === "escape" && state.reply) {
        cancelReply()
        return true
      }
      const action = keymap.action(key, "insert")
      if (action) return runAction(action, quit)
      return false
    }
    if (key.name === "escape") return back()
    const action = keymap.action(key, "normal")
    if (action) return runAction(action, quit)
    return false
  }

  /**
   * The command center's keys: the query is what the user types, so every key
   * is taken here — the dialog's `keys` and the app's fallback both land on
   * this, whichever the focused pane leaves over.
   */
  function commandCenterKeys(key: Key): boolean {
    if (key.name === "escape") {
      closeCommandCenter()
      return true
    }
    if (key.name === "backspace") {
      state.commandCenter.query = state.commandCenter.query.slice(0, -1)
      state.commandCenter.index = 0
      return true
    }
    if (typesText(key)) {
      state.commandCenter.query += key.text
      state.commandCenter.index = 0
      return true
    }
    // A page is the rows the panel shows, not the navigation default of ten.
    if (key.name === "pageup" || key.name === "pagedown") {
      const visible = commandCenterVisible()
      if (visible.length === 0) return true
      const step = commandCenterPage() * (key.name === "pagedown" ? 1 : -1)
      paletteList.highlight(String(clamp(state.commandCenter.index + step, 0, visible.length - 1)), key)
      return true
    }
    // The arrows, Home and End and Enter are the shared list behavior;
    // anything left over is swallowed so it cannot reach the panes.
    paletteList.keys(key)
    return true
  }

  /** The composer's status: sending, queued by SendGuard, failed, or a stale draft. */
  function composerStatus(draft: DraftView | null): { text: string; style: "muted" | "info" | "warning" | "destructive" } {
    if (draft && draft.stale) return { text: t("composer.staleDraft"), style: "warning" }
    if (state.send.status === "pending") return { text: t("composer.sending"), style: "info" }
    if (state.send.status === "queued") {
      return { text: t("composer.queued", { seconds: Math.max(0, state.send.queuedAt - state.now) }), style: "info" }
    }
    if (state.send.status === "failed") return { text: t("composer.failed", { error: state.send.error }), style: "destructive" }
    if (state.error !== "") return { text: state.error, style: "destructive" }
    return { text: "", style: "muted" }
  }

  let currentLayout: Layout = layoutFor(80, 24, "list")

  /**
   * The chat list as a list source for the shared behaviors: every row on
   * screen — a section header or a chat — is a value, so the highlight
   * checks, the chat commands and the scroll settle all read the one model
   * of what is drawn. It reads `chatListRows()` fresh on every call: the
   * rows are cheap and always current.
   */
  const chatSource: ListSource = {
    rowCount: () => chatListRows().length,
    values: () =>
      chatListRows().flatMap((row) => (row.kind === "section" ? [sectionValue(row.section.id)] : [row.chat.id])),
    has: (value) => chatSource.values().includes(value),
    isDisabled: () => false,
    labelOf: (value) => {
      const sectionId = sectionIdOf(value)
      if (sectionId !== null) {
        const section = chatSections().find((item) => item.id === sectionId)
        return section ? chatSectionLabel(section) : value
      }
      return state.chats.find((chat) => chat.id === value)?.name ?? value
    },
    rowIndexOf: (value) =>
      chatListRows().findIndex((row) => (row.kind === "section" ? sectionValue(row.section.id) : row.chat.id) === value),
  }
  const chatView = createListViewState()

  function drawListPane(frame: Frame, rect: { x: number; y: number; columns: number; rows: number }): void {
    const [titleRect, body] = split(rect, "rows", [1, -1])
    if (!titleRect || !body) return
    const chats = visibleChats()
    ensureHighlight()
    if (state.mode === "filter" || state.filter !== "") {
      text(frame, titleRect.x, titleRect.y, "/", frame.theme.heading, titleRect)
      Input.Root(
        frame,
        {
          id: "filter",
          label: t("list.filterLabel"),
          value: state.filter,
          placeholder: t("list.filterPlaceholder"),
          tabIndex: -1,
          onValueChange: (value) => {
            state.filter = value
            ensureHighlight()
            const first = visibleChats()[0]
            if (first) state.highlighted = first.id
          },
          onSubmit: () => {
            openHighlighted()
          },
          onFocus: (details) => {
            if (details.reason === "auto") return
            state.pane = "list"
            state.mode = "filter"
            focusDirty = false
            redraw()
          },
        },
        (root) => Input.Field(root, { x: titleRect.x + 2, y: titleRect.y, columns: Math.max(1, titleRect.columns - 2), rows: 1 }),
      )
    } else {
      drawTitle(frame, titleRect, t("list.title"), chats.length > 0 ? String(chats.length) : "", state.pane === "list")
    }
    const rows = chatListRows()
    const items = rows.map((row) =>
      row.kind === "section"
        ? { value: sectionValue(row.section.id), label: chatSectionLabel(row.section) }
        : { value: row.chat.id, label: row.chat.name },
    )
    Listbox.Root(
      frame,
      {
        id: "chats",
        label: "Chats",
        items,
        value: state.selectedChat,
        highlighted: state.highlighted,
        activation: "manual",
        loop: false,
        spaceSelects: false,
        onHighlight: (value) => {
          state.highlighted = value
        },
        onValueChange: (value) => {
          // A section header folds or unfolds its section instead of opening a chat.
          const sectionId = sectionIdOf(value)
          if (sectionId !== null) {
            toggleSection(sectionId)
            return
          }
          selectChat(value)
          setPane("thread")
        },
        onFocus: focused("list"),
      },
      // A custom body: the rows carry their own styles (the unread dot, the
      // bold unread name, the tree branches), which the default Item draw
      // cannot express. The scroll state is the Content part's own.
      (root) =>
        Listbox.Content(root, body, (content) => {
          // The Listbox stays mounted with no items so the pane always has a
          // focusable part: an empty list that drew no part left the focus on
          // the transcript while the pane said "list", and the keys went nowhere.
          if (rows.length === 0) {
            text(frame, body.x + 1, body.y, state.filter === "" ? t("list.empty") : t("list.noMatch"), frame.theme.muted, body)
            return
          }
          const list = content.api.items()
          const at = content.api.current()
          const rh = content.rect.rows
          // The wheel writes content.state.offset directly; hand it to the
          // shared settle so a scroll survives, then it follows the highlight.
          chatView.offset = content.state.offset
          chatView.reveal = content.state.reveal
          let offset = listSettle(chatView, chatSource, at, "top", rh)
          content.state.offset = offset
          content.state.reveal = false
          const index = Math.max(0, chatSource.rowIndexOf(at))
          const names = communityNames()
          // The sticky header: when the first visible row is a chat, the
          // section header that owns it has scrolled out of view; pin it to
          // the top on a colored background so the section stays visible.
          let sticky = stickySectionAt(rows, offset)
          if (sticky !== null && index >= offset + rh - 1) {
            // Keep the highlighted row visible above the pinned header.
            offset = clamp(offset + 1, 0, Math.max(0, list.length - rh))
            content.state.offset = offset
            sticky = stickySectionAt(rows, offset)
          }
          if (sticky !== null) {
            drawChatSectionSticky(
              frame,
              { x: content.rect.x, y: content.rect.y, columns: content.rect.columns, rows: 1 },
              sticky,
              t,
              names,
            )
          }
          const top = sticky === null ? 0 : 1
          for (let r = top; r < rh; r++) {
            const item = list[offset + r - top]
            const row = rows[offset + r - top]
            if (!item || !row) break
            drawChatListRow(
              frame,
              { x: content.rect.x, y: content.rect.y + r, columns: content.rect.columns, rows: 1 },
              row,
              t,
              { highlighted: item.value === at, unreadCount: state.chatList.unreadCount, communityNames: names },
            )
          }
        }),
    )
  }

  /**
   * The rows of the chat list: a flat list has one chat row per chat; the
   * grouped layout interleaves section headers and hangs a community's chats
   * on tree branches.
   */
  function chatListRows(): ChatRow[] {
    if (state.chatList.layout !== "flat") return chatRows(chatSections(), "grouped")
    // Flat keeps one recency-sorted run, with the archived chats at the bottom.
    const chats = visibleChats()
    const rows: ChatRow[] = []
    for (const chat of chats) if (!chat.archived) rows.push({ kind: "chat", chat, tree: "none" })
    for (const chat of chats) if (chat.archived) rows.push({ kind: "chat", chat, tree: "none" })
    return rows
  }

  /**
   * The section whose header has scrolled out of view over the first visible
   * row: the nearest section header above a chat row owns it. Null when the
   * first visible row is a header itself or there is no section (flat list).
   */
  function stickySectionAt(rows: ChatRow[], offset: number): ChatSection | null {
    if (rows[offset]?.kind !== "chat") return null
    for (let i = offset - 1; i >= 0; i--) {
      const row = rows[i]
      if (row?.kind === "section") return row.section
    }
    return null
  }

  /** The plain-text label of a section header, for the Listbox's bookkeeping. */
  function chatSectionLabel(section: ChatSection): string {
    const title = sectionTitle(section, t, communityNames())
    return `${section.collapsed ? "▸" : "▾"} ${title}`
  }

  /** The sections of the chat list, as the configuration asks for. */
  function chatSections(): ChatSection[] {
    return buildChatSections(visibleChats(), {
      pinnedMax: state.chatList.pinnedMax,
      collapsed: state.chatList.collapsed,
    })
  }

  /** The names of the communities, so a community section can be named. */
  function communityNames(): Map<string, string> {
    const names = new Map<string, string>()
    for (const community of state.directory.communities) names.set(community.id, community.name)
    return names
  }

  /** Folds or unfolds a section of the grouped chat list. */
  function toggleSection(sectionId: string): void {
    const folded = new Set(state.chatList.collapsed)
    if (folded.has(sectionId)) folded.delete(sectionId)
    else folded.add(sectionId)
    state.chatList = { ...state.chatList, collapsed: [...folded] }
    ensureHighlight()
    redraw()
  }

  /**
   * The directory pane: the contacts, the groups and the communities.
   *
   * It replaces the chat list when the user asks for it, so the layout is
   * the same two-pane split as the chat list. The tab key cycles the three
   * tabs; the group tab shows the participant count next to the name.
   */
  function drawDirectoryPane(frame: Frame, rect: { x: number; y: number; columns: number; rows: number }): void {
    const [titleRect, body] = split(rect, "rows", [1, -1])
    if (!titleRect || !body) return
    const tab = state.directory.tab
    const title = t(tab === "contacts" ? "directory.titleContacts" : tab === "groups" ? "directory.titleGroups" : "directory.titleCommunities")
    drawTitle(frame, titleRect, title, state.directory.loading ? t("directory.loading") : "", false)
    const items = directoryItems()
    if (items.length === 0) {
      text(frame, body.x + 1, body.y, state.directory.loading ? t("directory.loading") : t("directory.empty"), frame.theme.muted, body)
    }
    const labelWidth = Math.max(8, body.columns - 5)
    Listbox.Root(
      frame,
      {
        id: "directory",
        label: title,
        items: items.map((item) => ({ value: item.id, label: item.label })),
        value: state.directory.highlighted,
        highlighted: state.directory.highlighted,
        activation: "manual",
        loop: false,
        typeahead: false,
        spaceSelects: false,
        onHighlight: (value) => {
          state.directory.highlighted = value
          if (tab === "groups") void loadParticipants(value)
        },
        onFocus: focused("list"),
      },
      (root) => Listbox.Content(root, body),
    )
  }

  /** The rows of the directory pane, for the current tab. */
  function directoryItems(): { id: string; label: string }[] {
    const tab = state.directory.tab
    if (tab === "contacts") {
      return state.directory.contacts.map((c) => ({ id: c.id, label: contactLabel(c, Math.max(8, (currentLayout.list?.columns ?? 30) - 5)) }))
    }
    if (tab === "groups") {
      return state.directory.groups.map((g) => ({ id: g.id, label: groupLabel(g, Math.max(8, (currentLayout.list?.columns ?? 30) - 5)) }))
    }
    return state.directory.communities.map((c) => ({ id: c.id, label: communityLabel(c, Math.max(8, (currentLayout.list?.columns ?? 30) - 5)) }))
  }

  function contactLabel(contact: ContactView, columns: number): string {
    const name = contact.name || contact.id
    const status = contact.status !== "" ? `(${contact.status})` : ""
    const blocked = contact.isBlocked ? "[blocked]" : ""
    const line = `${name} ${status} ${blocked}`.trimEnd()
    return truncate(line, Math.max(1, columns))
  }

  function groupLabel(group: GroupView, columns: number): string {
    const name = group.name || group.id
    const topic = group.topic !== "" ? `(${group.topic})` : ""
    const count = group.participantCount > 0 ? `${group.participantCount}p` : ""
    const line = `${name} ${topic} ${count}`.trimEnd()
    return truncate(line, Math.max(1, columns))
  }

  function communityLabel(community: CommunityView, columns: number): string {
    const name = community.name || community.id
    const count = community.groupCount > 0 ? `${community.groupCount}g` : ""
    const line = `${name} ${count}`.trimEnd()
    return truncate(line, Math.max(1, columns))
  }

  function drawMainPane(frame: Frame, rect: { x: number; y: number; columns: number; rows: number }): void {
    const [titleRect, rest] = split(rect, "rows", [1, -1])
    if (!titleRect || !rest) return
    const viewId = viewChatId()
    const chat = state.chats.find((item) => item.id === viewId)
    const previewing = viewId !== state.selectedChat
    const title = chat ? chat.name : viewId ? viewId : t("main.noChat")
    const older = state.loadingOlder
      ? t("main.loadingOlder")
      : state.hasMore[viewId] !== false && state.transcript.offset === 0 && (state.messages[viewId]?.length ?? 0) > 0
        ? t("main.older")
        : ""
    const right = [older, previewing ? t("main.preview") : ""].filter((part) => part !== "").join(" · ")
    drawTitle(frame, titleRect, title, right, state.pane === "thread")
    const draft = currentDraft()
    const status = composerStatus(draft)
    Textarea.Root(
      frame,
      {
        id: "composer",
        label: "Message",
        value: state.composer,
        placeholder: state.canSend || !state.hubConnected ? t("composer.placeholder") : t("composer.placeholderReadOnly"),
        onValueChange: (value) => {
          state.composer = value
          state.emoji.index = 0
          if (trailingQuery(value)?.query !== state.emoji.dismissed) state.emoji.dismissed = ""
          const closed = closedShortcode(value)
          if (closed) {
            state.composer = `${value.slice(0, closed.start)}${closed.glyph}`
            composerReplaced = true
          }
          if (state.send.status === "failed") state.send = { status: "idle", text: "", queuedAt: 0, error: "" }
        },
        onSubmit: () => {
          // The Textarea takes Enter before the app's keys, so the picker's Enter is decided here.
          const choices = emojiChoices()
          const choice = choices[clamp(state.emoji.index, 0, choices.length - 1)]
          if (choice) completeEmoji(choice)
          else void sendCurrent()
        },
        onFocus: focused("composer"),
      },
      (root) => {
        const inner = Math.max(1, rest.columns - 2)
        const maxRows = Math.max(1, Math.min(currentLayout.composerMax, rest.rows - 4))
        if (composerReplaced) {
          composerReplaced = false
          root.api.setValue(state.composer)
        }
        const wanted = clamp(root.api.rows(inner), 1, maxRows)
        const reply = state.reply?.chat === viewId ? state.reply : null
        const [transcriptRect, ruleRect, inputRect] = split(rest, "rows", [-1, 1, wanted + (reply ? 1 : 0)])
        if (!transcriptRect || !ruleRect || !inputRect) return
        const theme = frame.theme
        const label = draft ? t(draft.stale ? "composer.draftStale" : "composer.draft", { agent: draft.agent }) : t("composer.compose")
        const labelStyle = draft ? (draft.stale ? theme.warning : theme.info) : state.pane === "composer" ? focusStyle(theme) : theme.muted
        const composerFocused = state.pane === "composer"
        drawRule(frame, ruleRect, `${composerFocused ? `${FOCUS_MARK} ` : ""}${label}`, labelStyle, status.text, theme[status.style], composerFocused ? theme.primary : undefined)
        drawTranscript(frame, transcriptRect)
        const inputY = inputRect.y + (reply ? 1 : 0)
        if (reply) {
          const line = { x: inputRect.x, y: inputRect.y, columns: inner, rows: 1 }
          text(frame, inputRect.x, inputRect.y, "↩ ", theme.info, line)
          text(frame, inputRect.x + 2, inputRect.y, truncate(t("composer.replyingTo", { name: reply.senderName, preview: reply.preview }), Math.max(1, inner - 2)), theme.muted, line)
        }
        text(frame, inputRect.x, inputY, "❯", state.pane === "composer" ? theme.primary : theme.muted, inputRect)
        Textarea.Field(root, { x: inputRect.x + 2, y: inputY, columns: inner, rows: wanted })
      },
    )
  }

  /** The shortcode picker: a small box over the bottom rows of the transcript, above the composer. */
  function drawEmojiPicker(frame: Frame, area: { x: number; y: number; columns: number; rows: number }): void {
    const choices = emojiChoices()
    if (choices.length === 0 || area.rows < 1) return
    const shown = choices.slice(0, area.rows)
    const at = clamp(state.emoji.index, 0, shown.length - 1)
    const x = area.x + 1
    const width = Math.min(area.columns - 1, Math.max(...shown.map((choice) => widthOf(choice.name) + 8)))
    const theme = frame.theme
    shown.forEach((choice, index) => {
      const y = area.y + area.rows - shown.length + index
      const box = { x, y, columns: width, rows: 1 }
      // Palette black on white (like the QR): a solid box, so blank cells overwrite what is under it.
      const style = index === at ? focusStyle(theme) : { fg: 0, bg: 7 }
      const label = ` ${choice.glyph}  :${choice.name}:`
      text(frame, x, y, `${label}${" ".repeat(Math.max(0, width - widthOf(label)))}`, style, box)
    })
  }

  /**
   * The focused ScrollArea scrolls on any arrow, with or without Shift or Ctrl, and so would take
   * them before the app's keys do. The transcript's arrows move the message cursor instead, so the
   * viewport's key handler offers every navigation key to the app first and scrolls only for the
   * keys the app leaves.
   */
  function interceptTranscriptKeys(api: TranscriptScrollApi): void {
    if (wrappedTranscriptApi === api) return
    wrappedTranscriptApi = api
    const original = api.scroll.bind(api)
    api.scroll = (key: Key) => {
      if (state.pane === "thread" && state.mode === "normal" && keys(key, () => opts.quit?.())) return true
      return original(key)
    }
  }

  function drawTranscript(frame: Frame, rect: { x: number; y: number; columns: number; rows: number }): void {
    const viewId = viewChatId()
    syncPreview(viewId)
    const list = state.messages[viewId] ?? []
    const lines = transcriptRows(list, Math.max(4, rect.columns - 1), state.now, state.i18n)
    transcriptLines = lines
    ScrollArea.Root(
      frame,
      {
        id: "transcript",
        label: "Transcript",
        total: lines.length,
        stickToEnd: true,
        anchor: "end",
        onOffsetChange: (offset) => {
          if (offset === 0) void loadOlder()
        },
        onFocus: focused("thread"),
      },
      (area) => {
        transcriptApi = area.api
        interceptTranscriptKeys(area.api)
        if (scrollToEnd) {
          area.api.scrollToEnd()
          scrollToEnd = false
        }
        ScrollArea.Viewport(area, rect, (viewport) => {
          const offset = viewport.api.offset()
          state.transcript = { offset, total: lines.length, rows: viewport.rect.rows, atEnd: viewport.api.isAtEnd() }
          if (lines.length === 0) {
            const message = state.loadingOlder ? t("transcript.loadingOlder") : viewId ? t("transcript.empty") : t("main.noChat")
            text(frame, viewport.rect.x + 1, viewport.rect.y, message, frame.theme.muted, viewport.rect)
            return
          }
          ensureCursor()
          const selected = selectedIds()
          state.select.count = selected.size
          drawTranscriptRows(frame, viewport.rect, lines, offset, { selected, cursor: state.select.cursor, focused: state.pane === "thread" })
          drawEmojiPicker(frame, viewport.rect)
        })
      },
    )
  }

  function drawAuthDialog(frame: Frame): void {
    const open = state.mode === "auth"
    Dialog.Root(
      frame,
      {
        id: "auth",
        label: t("dialog.authTitle"),
        open,
        title: ` ${t("dialog.authTitle")} `,
        onOpenChange: (next) => {
          if (!next && state.mode === "auth") closeAuth()
        },
        keys: (key) => {
          if (key.event === "release" || key.name !== "char") return false
          const info = state.auth.info
          if (state.auth.confirmLogout) {
            if (key.text === "y") void authLogout()
            else if (key.text === "n") state.auth.confirmLogout = false
            else return false
            redraw()
            return true
          }
          if (key.text === "r") void authLogin("qr")
          else if (key.text === "c") void authLogin("code")
          else if (key.text === "o" && info?.state === "linked") state.auth.confirmLogout = true
          else if (key.text === "q") closeAuth()
          else return false
          redraw()
          return true
        },
      },
      (root) => {
        if (!open) return
        const info = state.auth.info
        const matrix = info && info.state === "pairing" && info.mode === "qr" && info.qr !== "" ? qrMatrix(info.qr) : null
        const cells = matrix ? qrCells(matrix) : []
        const qrColumns = matrix ? (matrix[0]?.length ?? 0) : 0
        const wantRows = 4 + (matrix ? cells.length + 2 : 4)
        const width = Math.min(frame.rect.columns - 2, Math.max(58, qrColumns + 4))
        const height = Math.min(frame.rect.rows - 2, wantRows)
        Dialog.Content(root, center(frame.rect, width, height), (content) => {
          const inner = { x: content.rect.x + 1, y: content.rect.y, columns: Math.max(1, content.rect.columns - 2), rows: content.rect.rows }
          const theme = frame.theme
          let y = inner.y
          const line = (value: string, style: StyleInput = theme.selected): void => {
            if (y < inner.y + inner.rows) text(frame, inner.x, y, truncate(value, inner.columns), style, inner)
            y += 1
          }
          if (!info) {
            line(t("dialog.authLoading"), theme.muted)
            return
          }
          if (state.auth.confirmLogout) {
            line(t("dialog.authLogoutAsk"), theme.warning)
            y += 1
            line(t("dialog.authLogoutKeys"))
            return
          }
          if (info.state === "linked") {
            line(t("dialog.authLinked", { phone: info.phone }), theme.success)
            y += 1
            line(t("dialog.authLinkedKeys"), theme.muted)
          } else if (info.state === "unlinked") {
            line(t("dialog.authUnlinked"))
          } else if (matrix) {
            line(t("dialog.authScan"), theme.heading)
            const room = inner.rows - (y - inner.y) - 1
            if (cells.length > room || qrColumns > inner.columns) {
              line(t("dialog.authBigger"), theme.warning)
            } else {
              const left = inner.x + Math.floor((inner.columns - qrColumns) / 2)
              cells.forEach((row) => {
                row.forEach((cell, x) => text(frame, left + x, y, "▀", { fg: cell.fg, bg: cell.bg }, inner))
                y += 1
              })
            }
            line(t("footer.auth"), theme.muted)
          } else {
            line(t("dialog.authCode"), theme.heading)
            y += 1
            line(`    ${info.code}`, theme.primary)
            y += 1
            line(t("footer.auth"), theme.muted)
          }
        })
      },
    )
  }

  function drawHealthDialog(frame: Frame): void {
    const open = state.mode === "health"
    Dialog.Root(
      frame,
      {
        id: "health",
        label: t("dialog.healthTitle"),
        open,
        title: ` ${t("dialog.healthTitle")} `,
        onOpenChange: (next) => {
          if (!next && state.mode === "health") closeHealth()
        },
        keys: (key) => {
          if (key.event === "release" || key.name !== "char") return false
          if (key.text === "r") void refreshHealth()
          else if (key.text === "q") closeHealth()
          else return false
          redraw()
          return true
        },
      },
      (root) => {
        if (!open) return
        const lines = healthLines(state.health, state.i18n, state.now)
        const width = Math.min(frame.rect.columns - 2, 78)
        const inner = Math.max(1, width - 4)
        const wrapped: { text: string; tone: HealthTone }[] = []
        for (const line of lines) {
          if (line.text === "") wrapped.push(line)
          else for (const part of wrap(line.text, inner)) wrapped.push({ text: part, tone: line.tone })
        }
        const height = Math.min(frame.rect.rows - 2, wrapped.length + 2)
        Dialog.Content(root, center(frame.rect, width, height), (content) => {
          const box = { x: content.rect.x + 1, y: content.rect.y, columns: Math.max(1, content.rect.columns - 2), rows: content.rect.rows }
          const theme = frame.theme
          const style = (tone: HealthTone): StyleInput =>
            tone === "success" ? theme.success : tone === "destructive" ? theme.destructive : tone === "info" ? theme.info : tone === "warning" ? theme.warning : tone === "muted" ? theme.muted : tone === "heading" ? theme.heading : theme.selected
          wrapped.slice(0, box.rows).forEach((line, index) => text(frame, box.x, box.y + index, truncate(line.text, box.columns), style(line.tone), box))
        })
      },
    )
  }

  /** The accounts dialog: the accounts, their state, and the one in use. */
  function drawAccountsDialog(frame: Frame): void {
    const open = state.mode === "accounts"
    Dialog.Root(
      frame,
      {
        id: "accounts",
        label: t("dialog.accountsTitle"),
        open,
        title: ` ${t("dialog.accountsTitle")} `,
        onOpenChange: (next) => {
          if (!next && state.mode === "accounts") closeAccounts()
        },
        keys: (key) => {
          if (key.event === "release") return false
          if (key.name === "up" || (key.name === "char" && key.text === "k")) {
            moveAccount(-1)
            return true
          }
          if (key.name === "down" || (key.name === "char" && key.text === "j")) {
            moveAccount(1)
            return true
          }
          if (key.name === "enter") {
            switchAccount()
            return true
          }
          if (key.name === "char" && key.text === "q") {
            closeAccounts()
            return true
          }
          return false
        },
      },
      (root) => {
        if (!open) return
        const lines = accountLines(state.accounts, state.accountsIndex, state.i18n)
        if (state.accountsSource === "config") {
          lines.push({ text: t("accounts.fromConfig"), tone: "muted" })
        }
        const width = Math.min(frame.rect.columns - 2, 78)
        const inner = Math.max(1, width - 4)
        const wrapped: { text: string; tone: HealthTone }[] = []
        for (const line of lines) {
          if (line.text === "") wrapped.push(line)
          else for (const part of wrap(line.text, inner)) wrapped.push({ text: part, tone: line.tone })
        }
        const height = Math.min(frame.rect.rows - 2, wrapped.length + 2)
        Dialog.Content(root, center(frame.rect, width, height), (content) => {
          const box = { x: content.rect.x + 1, y: content.rect.y, columns: Math.max(1, content.rect.columns - 2), rows: content.rect.rows }
          const theme = frame.theme
          const style = (tone: HealthTone): StyleInput =>
            tone === "success" ? theme.success : tone === "destructive" ? theme.destructive : tone === "info" ? theme.info : tone === "warning" ? theme.warning : tone === "muted" ? theme.muted : tone === "heading" ? theme.heading : theme.selected
          wrapped.slice(0, box.rows).forEach((line, index) => text(frame, box.x, box.y + index, truncate(line.text, box.columns), style(line.tone), box))
        })
      },
    )
  }

  /**
   * The command center: opencode style. The main screen stays visible around a
   * centered panel whose surface is a palette background, a search line on
   * the first row, section headers, and one row per matching command: a
   * marker, the label, the description, and the shortcut at the right edge.
   * The wheel scrolls, a click picks a command, a click outside closes.
   *
   * The command center is the way to every command, so a command the footer
   * does not show is still one keystroke away.
   */
  function drawCommandCenterDialog(frame: Frame): void {
    const open = state.mode === "commandCenter"
    // The panel's surface: a palette-index background, black on dark
    // terminals and white on light ones, so the text keeps its contrast and
    // the main screen stays visible around the panel like opencode's. Every
    // cell the dialog draws has to carry it: a style without a bg resets the
    // cell to the default background, which is what made the text look
    // patchy.
    const shade = frame.background ? shadeOf(frame.background) : shadeOfColorFgBg(shadeOverride)
    const panelBg = noColor ? undefined : shade === "light" ? 7 : shade === "dark" ? 0 : 8
    const onPanel = (style: StyleInput | undefined): StyleInput | undefined =>
      panelBg === undefined ? style : restyle(style, { bg: panelBg })
    CommandPalette.Root(
      frame,
      {
        id: "commandCenter",
        label: t("dialog.commandCenterTitle"),
        open,
        title: ` ${t("dialog.commandCenterTitle")} `,
        style: panelBg === undefined ? undefined : { bg: panelBg },
        onOpenChange: (next) => {
          if (!next && state.mode === "commandCenter") closeCommandCenter()
        },
        onKey: (key) => state.mode === "commandCenter" && commandCenterKeys(key),
        onMouse: (key) => state.mode === "commandCenter" && commandCenterMouse(key),
      },
      (root) => {
        if (!open) {
          commandCenterHit = null
          return
        }
        // The scrollable rows: a header row per section, then its commands.
        // A command row knows its place in `flat`, the list the cursor walks.
        const paletteRows = paletteRowsNow()
        const flat = paletteRows.flatMap((row) => (row.kind === "command" ? [row.command] : []))
        const width = Math.min(frame.rect.columns - 2, 96)
        const topGap = Math.floor(frame.rect.rows / 4)
        const maxListRows = Math.max(1, Math.min(22, Math.floor(frame.rect.rows / 2) - 4))
        const listRows = Math.min(maxListRows, Math.max(1, paletteRows.length))
        const height = Math.min(frame.rect.rows - 2, 5 + listRows)
        const rect = center(frame.rect, width, height)
        const panelY = frame.rect.y + topGap
        const panelRect = { x: rect.x, y: panelY, columns: width, rows: height }
        // The content part covers the screen so the mouse reaches it outside
        // the panel too; the panel and its border are drawn by hand inside.
        CommandPalette.Content(root, frame.rect, (content) => {
          const theme = frame.theme
          paint(content.frame, panelRect, content.style)
          const panelStyle = content.props.style
          const box =
            content.glyphs.border === "none"
              ? panelRect
              : drawBox(content.frame.cells, panelRect, {
                  title: content.props.title ?? "",
                  border: content.glyphs.border,
                  style: content.frame.styles.style(panelStyle ? mergeStyles(theme.border, panelStyle) : theme.border),
                  titleStyle: content.frame.styles.style(panelStyle ? mergeStyles(theme.heading, panelStyle) : theme.heading),
                })
          const query = state.commandCenter.query
          // Row 1: the search line — `›` plus the query, or the placeholder.
          text(frame, box.x, box.y, "› ", onPanel(theme.primary), box)
          if (query === "") {
            text(frame, box.x + 2, box.y, truncate(t("dialog.commandCenterSearch"), Math.max(1, box.columns - 2)), onPanel(theme.muted), box)
          } else {
            text(frame, box.x + 2, box.y, truncate(query, Math.max(1, box.columns - 2)), onPanel(theme.primary), box)
          }
          // Row 2 stays empty; the sections start on row 3.
          const listTop = box.y + 2
          if (flat.length === 0) {
            text(frame, box.x, listTop, truncate(t("dialog.commandCenterEmpty"), box.columns), onPanel(theme.muted), { x: box.x, y: listTop, columns: box.columns, rows: 1 })
            return
          }
          const at = clamp(state.commandCenter.index, 0, flat.length - 1)
          // The shared settle keeps the cursor's row in view; the window is
          // the slice of rows it returns.
          const first = paletteList.settle(listRows)
          const shown = paletteRows.slice(first, first + Math.max(1, listRows))
          // The mouse reads this on the next event: which shown row is which
          // command. Rows past the panel's bottom edge are not drawn, so they
          // are not clickable either.
          const drawn = Math.max(0, box.y + box.rows - listTop)
          commandCenterHit = {
            panel: panelRect,
            listY: listTop,
            shown: shown.slice(0, drawn).map((row) => (row.kind === "command" ? row.at : -1)),
            page: listRows,
          }
          shown.forEach((row, index) => {
            const y = listTop + index
            if (y >= box.y + box.rows) return
            const line = { x: box.x, y, columns: box.columns, rows: 1 }
            if (row.kind === "header") {
              const title = row.section.id === "suggested" ? t("dialog.suggested") : t("dialog.commands")
              text(frame, box.x, y, ` ${title}`, onPanel(theme.muted), line)
              return
            }
            const command = row.command
            const here = row.at === at
            // The highlight is a solid bar the whole row wide; it keeps the
            // plain inverse so it reads as a bar over the panel, not a patch.
            if (here) text(frame, box.x, y, " ".repeat(box.columns), focusStyle(theme), line)
            const style: StyleInput | undefined = here ? focusStyle(theme) : onPanel(undefined)
            const dimStyle = here ? focusStyle(theme) : onPanel(theme.muted)
            const keys = command.keys
            const keysWidth = widthOf(keys)
            const keysX = box.x + box.columns - keysWidth
            // Label on the left, its description dimmer, the shortcut on the right.
            const leftBudget = Math.max(1, keysX - box.x - 2)
            const label = truncate(command.label, leftBudget)
            const descBudget = Math.max(0, leftBudget - widthOf(label) - 1)
            const desc = command.description && descBudget > 0 ? ` ${truncate(command.description, descBudget)}` : ""
            const marker = here ? "▌" : " "
            let x = text(frame, box.x, y, marker, style, line)
            x = text(frame, x, y, ` ${label}`, style, line)
            if (desc !== "") x = text(frame, x, y, desc, dimStyle, line)
            if (keys !== "") text(frame, keysX, y, keys, dimStyle, line)
          })
        })
      },
    )
  }

  /**
   * The delete dialog: Delete for me is always the safe default; Delete for
   * everyone is shown disabled with its reason when the selection cannot use
   * it, the way the phone's own sheet explains the window.
   */
  function drawDeleteDialog(frame: Frame): void {
    const confirm = state.deleteConfirm
    const open = state.mode === "delete" && confirm !== null
    Dialog.Root(
      frame,
      {
        id: "delete",
        label: t("dialog.deleteTitle"),
        open,
        title: ` ${t("dialog.deleteTitle")} `,
        onOpenChange: (next) => {
          if (!next && state.mode === "delete") closeDeleteConfirm()
        },
        keys: (key) => {
          if (key.event === "release") return false
          if (key.name === "up" || (key.name === "char" && key.text === "k")) {
            moveDeleteConfirm(-1)
            redraw()
            return true
          }
          if (key.name === "down" || (key.name === "char" && key.text === "j")) {
            moveDeleteConfirm(1)
            redraw()
            return true
          }
          if (key.name === "enter") {
            void confirmDelete(deleteConfirmMode())
            return true
          }
          if (key.name === "escape") {
            closeDeleteConfirm()
            return true
          }
          return false
        },
      },
      (root) => {
        if (!open || !confirm) return
        const count = confirm.ids.length
        const question = count === 1 ? t("dialog.deleteQuestionOne") : t("dialog.deleteQuestionMany", { count })
        const width = Math.min(frame.rect.columns - 2, 58)
        const height = Math.min(frame.rect.rows - 2, 10)
        Dialog.Content(root, center(frame.rect, width, height), (content) => {
          const inner = { x: content.rect.x + 1, y: content.rect.y, columns: Math.max(1, content.rect.columns - 2), rows: content.rect.rows }
          const theme = frame.theme
          let y = inner.y
          const line = (value: string, style: StyleInput = theme.selected): void => {
            if (y < inner.y + inner.rows) text(frame, inner.x, y, truncate(value, inner.columns), style, inner)
            y += 1
          }
          line(question, theme.heading)
          line(t("dialog.deleteInChat", { chat: confirm.chatName }), theme.muted)
          if (confirm.preview !== "") line(confirm.preview, theme.muted)
          y += 1
          const options: { mode: "me" | "everyone"; label: string; enabled: boolean }[] = [
            { mode: "me", label: t("dialog.deleteForMe"), enabled: true },
            { mode: "everyone", label: t("dialog.deleteForEveryone"), enabled: confirm.everyone },
          ]
          options.forEach((option, index) => {
            const selected = confirm.index === index && option.enabled
            const style = selected ? focusStyle(theme) : option.enabled ? theme.selected : theme.muted
            const marker = selected ? "▌" : " "
            line(`${marker} ${option.label}`, style)
          })
          if (!confirm.everyone) line(t("dialog.deleteEveryoneUnavailable"), theme.muted)
          const keysY = inner.y + inner.rows - 1
          if (keysY > y) text(frame, inner.x, keysY, truncate(t("dialog.deleteKeys"), inner.columns), theme.muted, inner)
        })
      },
    )
  }

  function drawDialogs(frame: Frame): void {
    drawCommandCenterDialog(frame)
    drawAuthDialog(frame)
    drawHealthDialog(frame)
    drawAccountsDialog(frame)
    drawDeleteDialog(frame)
    const confirmOpen = state.mode === "confirm"
    const draft = currentDraft()
    Dialog.Root(
      frame,
      {
        id: "confirm",
        label: "Confirm",
        open: confirmOpen,
        title: ` ${t("dialog.discardTitle")} `,
        onOpenChange: (open) => {
          if (!open && state.mode === "confirm") state.mode = "normal"
        },
        keys: (key) => {
          if (key.event === "release") return false
          if (key.name === "char" && key.text === "y") {
            state.mode = "normal"
            void discardDraft()
            return true
          }
          if (key.name === "char" && key.text === "n") {
            state.mode = "normal"
            return true
          }
          return false
        },
      },
      (root) => {
        if (!confirmOpen) return
        Dialog.Content(root, center(frame.rect, Math.min(frame.rect.columns - 2, 50), 6), (content) => {
          const inner = { x: content.rect.x + 1, y: content.rect.y, columns: Math.max(1, content.rect.columns - 2), rows: content.rect.rows }
          const theme = frame.theme
          text(frame, inner.x, inner.y, truncate(draft ? t("dialog.discardQuestion", { agent: draft.agent }) : t("dialog.nothingToDiscard"), inner.columns), theme.heading, inner)
          text(frame, inner.x, inner.y + 1, truncate(draft ? draft.text : "", inner.columns), theme.muted, inner)
          text(frame, inner.x, inner.y + 3, t("dialog.discardKeys"), theme.selected, inner)
        })
      },
    )
  }

  /** Moves tui's focus to the pane the state names, once, after the frame's parts are drawn. */
  function applyFocus(frame: Frame): void {
    if (!focusDirty) return
    if (state.mode === "confirm" || state.mode === "delete" || state.mode === "auth" || state.mode === "health" || state.mode === "accounts") return
    const id = state.mode === "filter" ? "filter" : state.pane === "list" ? (state.directoryTabOpen ? "directory" : "chats") : state.pane === "thread" ? "transcript" : "composer"
    // The dirty flag stays set until the part's own onFocus clears it: a dialog
    // closing in the same frame restores the old focus after this runs, and a
    // flag cleared here would never be set again for the part that should have
    // the focus.
    frame.focus(id)
  }

  function view(frame: Frame): void {
    lastFrame = frame
    lastColumns = frame.rect.columns
    lastRows = frame.rect.rows
    state.now = nowSeconds()
    const background = frame.background
    const shade = background ? shadeOf(background) : shadeOfColorFgBg(shadeOverride)
    frame.theme = buildTheme(shade, noColor)
    const layout = layoutFor(frame.rect.columns, frame.rect.rows, state.pane)
    currentLayout = layout
    if (layout.status.rows > 0) drawStatusBar(frame, layout.status, state)
    if (state.directoryTabOpen) {
      if (layout.list) drawDirectoryPane(frame, layout.list)
    } else {
      if (layout.list) drawListPane(frame, layout.list)
    }
    if (layout.separator) drawSeparator(frame, layout.separator)
    if (layout.main) drawMainPane(frame, layout.main)
    state.emojiOpen = emojiChoices().length > 0
    drawFooter(frame, layout.hints, state, keymap)
    drawDialogs(frame)
    // The toast sits over everything but the dialogs.
    state.toasts = advanceToasts(state.toasts, Date.now())
    drawToast(frame, frame.rect, state.toasts.current, state.toasts.pending.length)
    applyFocus(frame)
  }

  return {
    state,
    view,
    keys,
    async start() {
      if (started) return
      started = true
      healthTimer = setInterval(() => {
        if (state.connection === "connected") void refreshHealth()
      }, opts.healthPollMs ?? 4000)
      healthTimer.unref?.()
      // The chat list and the open transcript follow the hub on a timer too,
      // so a message that arrived while the hub was quiet still shows up
      // without the user having to restart the TUI.
      chatTimer = setInterval(() => {
        if (state.connection !== "connected") return
        void pollChats()
      }, opts.chatPollMs ?? 5000)
      chatTimer.unref?.()
      // The config file is cheap to stat: a changed mtime reloads the keymap,
      // the chat list settings and the chrome language without a restart.
      configTimer = setInterval(checkConfig, opts.configPollMs ?? 2000)
      configTimer.unref?.()
      conn.start()
      await refresh()
    },
    stop() {
      stopped = true
      if (healthTimer) clearInterval(healthTimer)
      if (chatTimer) clearInterval(chatTimer)
      if (configTimer) clearInterval(configTimer)
      stopAuthPoll()
      conn.close()
    },
    refresh,
    openChat,
    loadOlder,
    sendCurrent,
    approveDraft,
    discardDraft,
    markRead,
    nextUnread,
    selectChat,
  }
}


/** Runs the TUI in the terminal until the user quits. */
export async function runTui(opts: RunTuiOptions = {}): Promise<number> {
  const native = createNativeClipboard(currentEnvironment())
  let appHandle: { stop: () => void; done: () => Promise<number>; redraw: () => void; focus: (id: string) => boolean } | null = null
  const controller = createTui({
    nativeCopy: opts.run ? undefined : (value) => void native(value),
    ...opts,
    quit: () => appHandle?.stop(),
  })
  const options: AppOptions = {
    mouse: { motion: false },
    surfaces: false,
    view: controller.view,
    keys: (key) => controller.keys(key, () => appHandle?.stop()),
    onSignal: () => {
      controller.stop()
    },
  }
  if (opts.run) {
    opts.run(options)
    await controller.start()
    return 0
  }
  appHandle = runApp(options)
  // tui-sdk only asks OSC 11 itself when RGB surfaces are on. We keep surfaces
  // off (no RGB cells), so ask for the background here; the reply arrives as a
  // `reply` key and only selects which ANSI palette indexes we emphasize.
  if (process.stdout.isTTY && process.env.TERM !== "linux") {
    process.stdout.write("\x1b]11;?\x07")
  }
  await controller.start()
  const code = await appHandle.done()
  controller.stop()
  return code
}

export { ACTIONS }
