# User flows

Every user-visible flow of wa, written as a state machine, with an honest account of what the product does with it today.

The machine-readable version of this document is `hub/src/flows/registry.ts`. The flow tables below are generated from it by `hub/scripts/flows-doc.ts`, and `hub/test/flows/doc-sync.test.ts` fails when the two disagree, so this document cannot describe a flow the registry does not have, or hide one the registry has.

## How to read a flow

A flow has four parts.

**States** are the situations a thing can be in. **Actions** are what a user or the product does. **Transitions** are the edges between them, and each edge may carry a **guard**: the condition that has to hold for the edge to be taken. The guards are named, not evaluated, in the registry. The runtime that evaluates them is `hub/src/flows/fsm.ts`, and it is deliberately small: a transition table and a reducer.

**Status** says what wa does with the flow today.

| Status | Meaning |
|---|---|
| `implemented` | The whole path works end to end for a user. |
| `partial` | wa does part of the path. The rest is listed under "What is missing". |
| `not-implemented` | wa does none of the path. |

**Reason** says why the rest is not built yet, so a gap has an owner rather than being an open question.

| Reason | Meaning |
|---|---|
| `shipped` | The flow is implemented. |
| `stability` | The rest waits until the part that exists is stable enough to build on. |
| `community-use` | The rest waits until the community asks for it. |
| `need` | The rest waits until wa itself needs it. |

A flow is `implemented` only when the whole path works. `wa search` exists, so search is implemented; `wa account list` existed while the hub had the method behind it, so listing profiles was `partial` until the command reached it. The registry names the modules that implement each flow, and `hub/test/flows/registry.test.ts` checks every one of those names against the files on disk. A claim that points at nothing that exists fails the test.

## Entities

Four things carry the flows.

**Account** is the identity the user acts as. It has three kinds: the linked device (the session on disk), the capability profile (which chats, which window, which fields, which chats may be drafted in) and the bearer token (the credential that binds a client to a profile). The device side moves through onboarding; the profile and token sides move through account management.

| Kind | Status | How wa handles it |
|---|---|---|
| `device` | implemented | The linked device is the session in wa's state directory. wa pairs it, keeps it, and reports when WhatsApp logs it out. |
| `profile` | implemented | A named set of capabilities, resolved from `$XDG_CONFIG_HOME/wa/profiles.json`. `wa account create`, `update`, `delete`, `list` and `select` are the supported way to write that file, and the file keeps the shape the hub reads. |
| `token` | implemented | A bearer secret bound to a profile. The human token is created on first start; agent tokens live in `tokens.json` at mode 0600. `wa token create` mints one, `wa token list` shows them and `wa token revoke` takes one away. |

**Chat** is a conversation with one contact or one group. A chat only exists for wa once WhatsApp has delivered it: wa resolves chat references against the chat directory, so there is no way to start a conversation with a number wa has never seen.

| Kind | Status | How wa handles it |
|---|---|---|
| `direct` | implemented | A one-to-one chat, addressed by JID. |
| `group` | implemented | A group chat, addressed by group JID, listed like any other chat. |
| `new` | not implemented | A conversation wa has never seen. The hub resolves chat references against the chat directory only, and a bare phone number is not a WhatsApp JID, so there is no way to start one. |

**Message** is one item in a chat. wa models every message as the same thing, a body of text plus a flag for what kind of message it is, so a reader never has to know the difference to read a chat. The kinds differ in how much of them wa carries.

| Kind | Status | How wa handles it |
|---|---|---|
| `markdown-text` | partial | Plain text is carried end to end. Markdown is not interpreted: `**bold**` stays five characters, and neither the TUI nor the agent projection renders emphasis. |
| `image` | partial | Arrives as `[IMAGE]` in the text plus a media flag. The picture is not fetched, stored or shown, and wa cannot send one. |
| `audio` | partial | Arrives as `[VOICE NOTE]` with its length plus a media flag. The audio is not downloaded or played, and wa cannot send one. |
| `attachment` | partial | Arrives as `[DOCUMENT]` with its file name plus a media flag. The file is not fetched, and wa cannot attach one. |
| `sticker` | partial | Arrives as `[STICKER]` plus a media flag. The sticker image is not carried. |
| `poll` | partial | Arrives as `[POLL]` with the poll name. The options and the votes do not reach the hub, and wa cannot create a poll. |
| `reaction` | partial | Arrives as its own event with the emoji, the chat, the message and the sender. wa shows and streams reactions but cannot send one, and does not keep reactions with the message. |
| `forward` | partial | The sidecar stores the forwarded flag, but the flag is not part of the wire shape, so the hub and the TUI never see it. |
| `reply` | implemented | Carries the id of the message it answers. wa can send one and the message it answers arrives with the id attached. |
| `edit` | partial | The sidecar stores the new text and marks the message edited, but the flag is not on the wire, so the hub shows the new text without saying it was edited. |
| `revoke` | partial | The sidecar marks the message revoked, but the flag is not on the wire, so the hub keeps showing the message. |

The pattern in that table is worth stating plainly: the sidecar understands far more kinds of message than the wire carries. Six of the eleven kinds lose information between the sidecar and the hub. Closing that gap means changing the wire shape in `docs/SIDECAR.md` and the `NetMessage` type, not only the hub.

**Daemon** is the wa process that serves the hub. It owns the endpoint the clients connect to, it keeps the session, the tokens and the drafts, and it runs the WhatsApp sidecar next to it. The daemon is something the user starts, stops and restarts, so it has a state machine of its own, and the states say how a user can tell them apart: not running (the endpoint is silent), starting (the process is up, the endpoint is not yet), running (the endpoint answers), running but the sidecar is unreachable (the endpoint answers but WhatsApp does not), stopping (the signal is in, the process has not gone) and restarting (the old one is gone, the new one is coming). A daemon that is up but cut off from WhatsApp is the state that most needs telling apart, because the user sees a working wa that cannot send. The hub daemon and the sidecar it runs are filed under this entity, not under the account: they are processes, not part of an identity.

## Why wa has its own state machine

A state machine library is the obvious way to write this, so the three plausible ones were measured rather than argued about. The spike lives in a scratch directory outside this repository, so no manifest here was touched while measuring.

The measurement is `scriptc coverage` from scriptc 0.5.2, the compiler that builds the shipped binary. It reports, per package, whether the code compiles to native code or has to run as a Node island. A Node island is a piece of the program that runs in Node.js at runtime, which means the release needs the libnode pack for its platform, a 97 MB dynamic library shipped next to the binary.

`xstate` 5.33.5:

```
statements analyzed   11
  compile statically    11  (100%)
    in dynamic tier     9

npm package compilation:
  xstate  static

Node islands
  gap  xstate@5.33.5
        raise-9de11213.cjs.js:1092:3: SC1090: computed method names are not supported yet
        +9 more reasons in 4 modules
```

`effect` 4.2.1, used with `Schema`:

```
statements analyzed   8
  compile statically    8  (100%)

Node islands
  runtime  effect@4.2.1
        SchemaGetter.js:1584:21: R1.6 SC2020: 'FormData' is a Node global that native code does not provide
        +43 more reasons in 22 modules
```

`effect` 4.2.1 without `Schema`, which is the smallest useful slice:

```
statements analyzed   6
  compile statically    6  (100%)

Node islands
  object-model  effect@4.2.1
        Context.js:72:3: R2.2 prototype mutation: 'Object.setPrototypeOf()'
        +29 more reasons in 14 modules
```

`@rivetkit/effect` 3.1.4, with its dependencies:

```
Node islands
  gap      @rivetkit/effect@3.1.4
        RivetError.js:5:24: SC1090: extending computed expressions are not supported yet
        +63 more reasons in 6 modules
  runtime  cbor-x@1.6.9
        decode.js:578:6: R1.1 code from strings: new Function()
  runtime  effect@4.2.1
        SchemaGetter.js:1584:21: R1.6 SC2020: 'FormData' is a Node global that native code does not provide
  runtime  rivetkit@3.1.4
        R1.2 SC2013: its createRequire import is used outside a supported call based on the current file

trusts unverified types   1 checked conversion on 1 claim
  ×1  @rivetkit/effect@3.1.4 declares step() as Effect<string, never, Workflow>
```

Every one of them reads as "fully static" in the coverage summary, which is the part that misleads. The static count describes the caller's own statements, not the library's. The Node island report underneath is the real answer, and all three libraries need an island.

The consequences were measured too, not estimated:

- Without the libnode pack installed, every one of the three builds fails with `SC8005: this program calls into Node.js (@scriptc/node), but no libnode pack is installed`. The release gate requires the binary to run on its own, so this is the end of the road.
- With the pack installed, the builds succeed with `note SC8001: package '...' runs in a Node island`, and the binary needs the pack next to it at runtime. Remove it and the binary dies with `scriptc: cannot load Node.js for this program's Node islands: dlopen(...)`.
- `--node-islands=off` fails the build outright, which is the configuration the release wants.
- `--native <package>` fails with `SC8003 npm package '...' is marked native but is outside the native subset`.
- The binaries get heavy: 3.4 MB for xstate, 82 MB for effect, 242 MB for rivetkit, plus a 97 MB `libnode.137.dylib` beside each.

So the decision is: no state machine library. wa carries its own, in `hub/src/flows/fsm.ts`, which is a transition table and a reducer over plain data. It compiles to native code with no island, no pack and no dependency.

What wa gave up by not taking one of the libraries: xstate would have given actor models, hierarchical states and a visual trace; effect would have given typed errors and a large effect system; rivetkit would have given durable workflows with resumable steps. None of those is what this document needs. What this document needs is a list of states, a list of actions and a list of edges that a test can check against the code, and that is a few dozen lines.

## How this document relates to the rest of the model

The registry is deliberately self-contained. It does not import from `hub/src/status.ts`, and it does not model the health states that `hub/src/health.ts` defines, because those are the hub's own words about a sidecar that does not answer the health method yet. Two things overlap and are worth naming:

- `hub/src/status.ts` already knows about a logged-out device, with `LOGGED_OUT_MESSAGE` and `LOGGED_OUT_ACTION`. The flow `runtime.logged-out-device` describes the same product fact from the user's side, and `onboard.device-unlink` describes the recovery.
- The draft states in `hub/src/drafts.ts` (`pending`, `sent`, `discarded`, `stale`, `expired`) are the message entity's `drafted`, `approved`, `discarded`, `stale` and `expired` states. The registry names the same states and adds the ones a message can be in before anyone writes it.

The health model and the sidecar restart have both landed, so the runtime flows name them: `runtime.sidecar-restart` describes the command as it works today, stop, start, verify, roll back. What is still missing is on the sidecar side. The Go sidecar does not answer the health method, so the hub reads the plain status result instead, and the restart can only tell whether the sidecar is connected, not which state it is in. When the sidecar answers health, the runtime flows will grow a state and the registry will change with it. That is the intended direction: the registry follows the product, it does not lead it.

## The flows

## Flow index

| Flow | Title | Status | Reason |
|---|---|---|---|
| `onboard.pair-code` | Pair a device with a code | implemented | `shipped` |
| `onboard.pair-qr` | Pair a device with a QR code | implemented | `shipped` |
| `onboard.re-pair-refusal` | Refuse to re-pair over an existing session | implemented | `shipped` |
| `onboard.migrate` | Migrate a legacy whatsapp-tui session | implemented | `shipped` |
| `onboard.import-nchat` | Import an nchat configuration | implemented | `shipped` |
| `onboard.warmup` | Read-only warmup after pairing | implemented | `shipped` |
| `onboard.device-unlink` | Unlink the device | partial | `stability` |
| `account.create` | Create a profile | implemented | `shipped` |
| `account.list` | List profiles | implemented | `shipped` |
| `account.select` | Select the profile a client acts as | implemented | `shipped` |
| `account.update` | Change what a profile may do | implemented | `shipped` |
| `account.delete` | Remove a profile | implemented | `shipped` |
| `account.status` | See the state of an account | implemented | `shipped` |
| `account.status-text` | The account's own status | not implemented | `community-use` |
| `account.token-lifecycle` | Mint and revoke the tokens that act for the user | implemented | `shipped` |
| `daily.status` | Check the connection and what is allowed | implemented | `shipped` |
| `daily.chat-list` | List the chats | implemented | `shipped` |
| `daily.read` | Read a chat | implemented | `shipped` |
| `daily.search` | Search the messages | implemented | `shipped` |
| `daily.send` | Send a message as the human | implemented | `shipped` |
| `daily.draft-put` | Put a draft in a chat | implemented | `shipped` |
| `daily.draft-list` | List the drafts waiting for review | implemented | `shipped` |
| `daily.draft-discard` | Throw a draft away | implemented | `shipped` |
| `daily.draft-approve` | Review a draft and send it | implemented | `shipped` |
| `daily.watch` | Watch the events as they happen | implemented | `shipped` |
| `daily.tui-session` | Work in the terminal UI | implemented | `shipped` |
| `daily.tui-preview` | Look at the TUI without a WhatsApp account | implemented | `shipped` |
| `agent.mcp` | Read and draft through the MCP server | implemented | `shipped` |
| `agent.token` | Give an agent its own credential | implemented | `shipped` |
| `agent.read-only-boundary` | Keep the agent out of the send path | implemented | `shipped` |
| `runtime.hub-start` | Start the hub daemon | implemented | `shipped` |
| `runtime.hub-stop` | Stop the hub daemon | implemented | `shipped` |
| `runtime.hub-status` | Ask whether the hub is running | implemented | `shipped` |
| `runtime.daemon-restart` | Restart the hub daemon | implemented | `shipped` |
| `runtime.sidecar-start` | Start the sidecar | implemented | `shipped` |
| `runtime.sidecar-stop` | Stop the sidecar | partial | `stability` |
| `runtime.sidecar-status` | Ask the sidecar how it is doing | implemented | `shipped` |
| `runtime.sidecar-restart` | Restart the sidecar | partial | `stability` |
| `runtime.logged-out-device` | Notice that the device was logged out | partial | `stability` |

## Kind index

| Kind | Status |
|---|---|
| `device` | implemented |
| `profile` | implemented |
| `token` | implemented |
| `direct` | implemented |
| `group` | implemented |
| `new` | not implemented |
| `markdown-text` | partial |
| `image` | partial |
| `audio` | partial |
| `attachment` | partial |
| `sticker` | partial |
| `poll` | partial |
| `reaction` | partial |
| `forward` | partial |
| `reply` | implemented |
| `edit` | partial |
| `revoke` | partial |

## Account kinds

| Kind | Status | Reason | How wa handles it |
|---|---|---|---|
| `device` | implemented | `shipped` | The linked device is the session in wa's state directory. wa pairs it, keeps it, and reports when WhatsApp logs it out. |
| `profile` | implemented | `shipped` | A profile is a named set of capabilities (which chats, which window, which fields, which chats may be drafted in). The hub resolves profiles from $XDG_CONFIG_HOME/wa/profiles.json, and wa account create, update, delete, list and select are the supported way to write that file. |
| `token` | implemented | `shipped` | A token is a bearer secret that binds a client to a profile. The human token lives in human.token and is created on first start; agent tokens live in tokens.json. wa token create mints one, wa token list shows them and wa token revoke takes one away. |

## Chat kinds

| Kind | Status | Reason | How wa handles it |
|---|---|---|---|
| `direct` | implemented | `shipped` | A one-to-one chat, addressed by JID. |
| `group` | implemented | `shipped` | A group chat, addressed by group JID, listed like any other chat. |
| `new` | not implemented | `need` | wa cannot open a conversation that WhatsApp has not delivered yet. The hub resolves chat references against the chat directory only, and a bare phone number is not a WhatsApp JID, so there is no way to start a conversation from a number. |

## Message kinds

| Kind | Status | Reason | How wa handles it |
|---|---|---|---|
| `markdown-text` | partial | `stability` | Plain text is carried end to end: sent, received, searched, projected to agents. Markdown is not interpreted. A message body keeps its asterisks and backticks as characters, and neither the TUI nor the agent projection renders emphasis. |
| `image` | partial | `stability` | An image arrives as a media tag in the text, for example [IMAGE], plus a media flag on the message. The picture itself is not fetched, stored or shown, and wa cannot send one. |
| `audio` | partial | `stability` | A voice note arrives as [VOICE NOTE] with its length in the text plus a media flag. wa does not download or play the audio, and cannot send one. |
| `attachment` | partial | `stability` | A document arrives as [DOCUMENT] with its file name plus a media flag. wa does not fetch the file and cannot attach one. |
| `sticker` | partial | `stability` | A sticker arrives as [STICKER] plus a media flag. wa does not carry the sticker image itself. |
| `poll` | partial | `stability` | A poll arrives as [POLL] with the poll name. The options and the votes do not reach the hub, and wa cannot create a poll. |
| `reaction` | partial | `stability` | A reaction arrives as its own event: the emoji, the chat, the message it answers and who sent it. wa shows reactions and streams them to watchers, but it cannot send one and does not keep reactions with the message. |
| `forward` | partial | `stability` | The sidecar notices that a message was forwarded and stores the flag in its metadata database, but the flag is not part of the wire shape, so the hub and the TUI never see it. |
| `reply` | implemented | `shipped` | A reply carries the id of the message it answers. wa can send one (wa send --reply-to, and the TUI composer), and the message it answers arrives with the id attached. |
| `edit` | partial | `stability` | When a message is edited, the sidecar stores the new text and marks the message edited. The edited flag is not on the wire, so the hub shows the new text without saying that it was edited. |
| `revoke` | partial | `stability` | When a message is revoked, the sidecar marks it revoked in its metadata database. The flag is not on the wire, so the hub keeps showing the message. |

## Onboarding

Everything between having no account and having a linked device: pairing, refusing to pair twice, bringing a legacy session over, and the read-only window that follows a new link.

### `onboard.pair-code` Pair a device with a code

The user runs wa pair --phone +15550000001, wa asks the sidecar for a pair code, prints the eight-character code and waits while the phone links the device. When the link lands, wa waits for history sync, writes the session and reports how many chats and messages arrived.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `unpaired` | No session on disk. |
| `spawning` | The pairing binary is starting. |
| `code-shown` | The code is printed and the user is reading it on the phone. |
| `linking` | The phone confirmed the link. |
| `history` | WhatsApp is delivering the chat history. |
| `linked` | The session is written. |
| `error` | The wizard failed. |

| Action | What it means |
|---|---|
| `pair` | wa pair runs and starts the pairing process. |
| `code` | The code is known. |
| `success` | The phone linked the device. |
| `history-start` | WhatsApp started delivering the history. |
| `history-done` | History sync finished. |
| `fail` | The wizard failed. |

| From | Action | To | Guard |
|---|---|---|---|
| `unpaired` | `pair` | `spawning` |  |
| `spawning` | `code` | `code-shown` |  |
| `code-shown` | `success` | `linking` |  |
| `linking` | `history-start` | `history` |  |
| `history` | `history-done` | `linked` |  |
| `spawning` | `fail` | `error` |  |
| `code-shown` | `fail` | `error` |  |
| `linking` | `fail` | `error` |  |

Implemented by:

- `hub/src/onboard/pair.ts` (`runPair`, `parsePairLine`, `nodeSpawn`): The pairing wizard and the stage machine.
- `hub/src/cli/main.ts` (`run`): The wa pair command.
- `hub/src/cli/qr.ts` (`qrPlainLines`): Prints the code as plain text.

### `onboard.pair-qr` Pair a device with a QR code

The user runs wa pair --qr, wa renders the pairing payload as a QR code in the terminal and the phone scans it. The rest of the flow is the same as the code flow: link, history sync, session written.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `unpaired` | No session on disk. |
| `spawning` | The pairing binary is starting. |
| `qr-shown` | The QR code is drawn in the terminal. |
| `linking` | The phone scanned the code and linked the device. |
| `history` | WhatsApp is delivering the chat history. |
| `linked` | The session is written. |
| `error` | The wizard failed. |

| Action | What it means |
|---|---|
| `pair` | wa pair --qr runs and starts the pairing process. |
| `qr` | The QR payload is known. |
| `success` | The phone linked the device. |
| `history-start` | WhatsApp started delivering the history. |
| `history-done` | History sync finished. |
| `fail` | The wizard failed. |

| From | Action | To | Guard |
|---|---|---|---|
| `unpaired` | `pair` | `spawning` |  |
| `spawning` | `qr` | `qr-shown` |  |
| `qr-shown` | `success` | `linking` |  |
| `linking` | `history-start` | `history` |  |
| `history` | `history-done` | `linked` |  |
| `spawning` | `fail` | `error` |  |
| `qr-shown` | `fail` | `error` |  |
| `linking` | `fail` | `error` |  |

Implemented by:

- `hub/src/cli/qr.ts` (`qrTerminalLines`, `qrPlainLines`): Draws the QR code in the terminal.
- `hub/src/tui/qr.ts` (`qrMatrix`): Turns the payload into a matrix.
- `hub/src/onboard/pair.ts` (`runPair`): The pairing wizard.

### `onboard.re-pair-refusal` Refuse to re-pair over an existing session

If a session already exists, wa pair refuses to replace it and says so, because a silent re-pair is how an account gets restricted. The user has to ask for it with --force. wa never re-pairs on its own, not even after a logout.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `unpaired` | No session on disk. |
| `refused` | A session exists and the user did not pass --force. |
| `forced` | The user passed --force, so the wizard may replace the session. |
| `pairing` | The wizard is running. |

| Action | What it means |
|---|---|
| `pair` | wa pair runs. |
| `force` | The user passed --force. |
| `session-exists` | wa found a session on disk. |
| `start` | The wizard starts. |

| From | Action | To | Guard |
|---|---|---|---|
| `unpaired` | `pair` | `pairing` |  |
| `unpaired` | `session-exists` | `refused` |  |
| `refused` | `force` | `forced` |  |
| `forced` | `start` | `pairing` |  |

Implemented by:

- `hub/src/onboard/pair.ts` (`runPair`): Refuses without --force and names the way out.
- `hub/src/onboard/onboard.ts` (`sessionExists`): Finds the session on disk.
- `hub/src/cli/main.ts` (`run`): The --force flag.

### `onboard.migrate` Migrate a legacy whatsapp-tui session

The user runs wa migrate to copy a legacy whatsapp-tui session into wa's own state directory. The copy is explicit, never automatic, refuses to overwrite an existing session unless --force is passed, and never touches the source files. --dry-run previews what would be copied.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `idle` | Nothing copied yet. |
| `preview` | A dry run listed what would be copied. |
| `refused` | A session is already there and --force was not passed. |
| `copying` | Files are being copied. |
| `copied` | The session was copied. |
| `skipped` | Some files were skipped, with a reason each. |
| `failed` | The copy failed. |

| Action | What it means |
|---|---|
| `dry-run` | wa migrate --dry-run. |
| `copy` | wa migrate runs for real. |
| `force` | The user passed --force. |
| `finish` | The copy finished. |
| `fail` | The copy failed. |

| From | Action | To | Guard |
|---|---|---|---|
| `idle` | `dry-run` | `preview` |  |
| `idle` | `copy` | `copying` |  |
| `idle` | `copy` | `refused` | `session-exists` |
| `refused` | `force` | `copying` |  |
| `copying` | `finish` | `copied` |  |
| `copying` | `finish` | `skipped` | `something-skipped` |
| `copying` | `fail` | `failed` |  |

Implemented by:

- `hub/src/onboard/migrate.ts` (`migrateFromWhatsappTui`, `formatMigrateResult`): The copy and its report.
- `hub/src/onboard/onboard.ts` (`legacySessionDbPath`, `sessionDbPath`): Source and target paths.

### `onboard.import-nchat` Import an nchat configuration

The user runs wa import nchat to adopt an nchat installation: its key bindings, its theme, its application settings and, with --adopt-session, its session. wa writes what it understood into its own config directory and reports what it could not map.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `idle` | Nothing imported yet. |
| `preview` | A dry run listed what would be imported. |
| `importing` | Files are being read and written. |
| `imported` | The configuration was adopted. |
| `partial` | Some settings were adopted and some were reported as unmapped. |
| `failed` | The import failed. |

| Action | What it means |
|---|---|
| `dry-run` | wa import nchat --dry-run. |
| `import` | wa import nchat runs for real. |
| `adopt-session` | The user passed --adopt-session. |
| `finish` | The import finished. |
| `fail` | The import failed. |

| From | Action | To | Guard |
|---|---|---|---|
| `idle` | `dry-run` | `preview` |  |
| `idle` | `import` | `importing` |  |
| `idle` | `adopt-session` | `importing` | `session-found` |
| `importing` | `finish` | `imported` |  |
| `importing` | `finish` | `partial` | `something-unmapped` |
| `importing` | `fail` | `failed` |  |

Implemented by:

- `hub/src/importers/nchat.ts` (`importNchat`, `detectSessions`, `formatSummary`): Reads nchat config and writes wa's own.
- `hub/src/tui/keymap.ts` (`ACTIONS`): Uses nchat's action names where an equivalent exists.

### `onboard.warmup` Read-only warmup after pairing

Right after a link, wa lets the user read but not send. The window is two days by default: that is wa's own deliberate default, not a WhatsApp rule, because a link that starts sending right away looks like a bot and puts the WhatsApp account at risk, and the window lets the link settle and lets the person read first. WA_WARMUP_DAYS changes how long the window lasts and 0 turns it off. Sending inside the window is refused with a message that says all of this.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `warming-up` | Inside the read-only window. |
| `linked` | The window passed and sending is allowed by the warmup rule. |
| `blocked` | A send was refused because of the warmup. |

| Action | What it means |
|---|---|
| `send-attempt` | A send was requested. |
| `warmup-elapsed` | The window passed. |

| From | Action | To | Guard |
|---|---|---|---|
| `warming-up` | `send-attempt` | `blocked` |  |
| `blocked` | `send-attempt` | `blocked` |  |
| `warming-up` | `warmup-elapsed` | `linked` |  |
| `blocked` | `warmup-elapsed` | `linked` |  |

Implemented by:

- `hub/src/onboard/warmup.ts` (`warmupStatus`, `warmupDays`): Reads the pairing record and the window.
- `hub/src/daemon/sendguard.ts` (`SendGuard`): The warmup gate refuses sends.

### `onboard.device-unlink` Unlink the device

Unlinking the device from the phone is the user's job, not wa's. wa detects that WhatsApp logged the device out, reports it in wa status, wa doctor and the MCP status tool, and says what to do: unlink the device on the phone, then run wa pair again. wa does not touch the session and does not re-pair on its own.

- Status: **partial**
- Reason: `stability`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The device is linked and usable. |
| `logged-out` | WhatsApp logged the device out. |
| `reported` | wa said so and told the user what to do. |
| `unlinked` | The user unlinked the device on the phone. |
| `re-paired` | The user ran wa pair again. |

| Action | What it means |
|---|---|
| `logout-detected` | The sidecar reported a logged-out device. |
| `report` | wa showed the logout message. |
| `unlink-manual` | The user unlinked on the phone. |
| `re-pair` | The user ran wa pair. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `logout-detected` | `logged-out` |  |
| `logged-out` | `report` | `reported` |  |
| `reported` | `unlink-manual` | `unlinked` |  |
| `unlinked` | `re-pair` | `re-paired` |  |
| `logged-out` | `re-pair` | `re-paired` |  |

Implemented by:

- `hub/src/status.ts` (`shapeStatus`, `LOGGED_OUT_MESSAGE`, `LOGGED_OUT_ACTION`): The logout state and what to do about it.
- `hub/src/onboard/doctor.ts` (`deviceCheck`, `runDoctor`): The device check in wa doctor.
- `hub/src/daemon/daemon.ts` (`Daemon`): Reports logged_out in the status method.

What is missing:

- wa cannot unlink the device itself: the sidecar protocol has no unlink method, so the step stays a manual action on the phone.
- wa cannot re-pair automatically after a logout, on purpose, so the re-pair step is a manual wa pair run.

## Account management

The account is the identity the user acts as: a capability profile and the tokens that carry it. The account commands and the token commands write the profiles file the hub reads, and the MCP server and the TUI show the same accounts.

### `account.create` Create a profile

A user wants a second profile: an agent profile that may read one team chat and draft in it, or a second personal profile. wa account create writes it to the profiles file the hub reads, and restarts a running hub so it is enforced right away.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `unpaired` | The profile does not exist. |
| `created` | The profile exists in the profiles file. |
| `loaded` | The hub resolved the profile and enforces it. |

| Action | What it means |
|---|---|
| `create` | The user asks for a new profile. |
| `write` | The profile is written to the profiles file. |
| `restart` | The hub is restarted and picks the profile up. |

| From | Action | To | Guard |
|---|---|---|---|
| `unpaired` | `create` | `created` |  |
| `created` | `write` | `created` |  |
| `created` | `restart` | `loaded` |  |

Implemented by:

- `hub/src/cli/account.ts` (`createAccountProfile`, `writeProfiles`, `buildProfile`): Validates the capabilities, writes the profiles file atomically and keeps the shape the hub reads.
- `hub/src/cli/account-command.ts` (`runAccountCommand`, `capabilitiesFrom`): The wa account create command.
- `hub/src/cli/main.ts` (`run`): Dispatches wa account and the capability flags.

### `account.list` List profiles

The user wants to see which profiles exist and what each may do. wa account list asks the hub for the profiles and falls back to the configuration file when the hub will not serve the list, so the answer is there either way.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running with its profiles. |
| `listed` | The profiles were returned. |

| Action | What it means |
|---|---|
| `list` | The client asks for the profiles. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `list` | `listed` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The profiles.list method of the hub API.
- `hub/src/daemon/main.ts` (`loadProfiles`): Reads the profiles file.
- `hub/src/cli/account.ts` (`collectAccounts`, `profilesFromFile`): The accounts, with the hub as the source and the file as the fallback.
- `hub/src/cli/output.ts` (`renderAccounts`): Renders the accounts for a human.

### `account.select` Select the profile a client acts as

The user picks who they are for a run: wa --profile assistant, or the WA_PROFILE environment variable, or the profile a token was minted for. The hub resolves the profile, enforces its capabilities and aliases chat ids for agent profiles.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `selected` | A client is bound to a profile. |
| `enforced` | Every request of that client is checked against the profile. |

| Action | What it means |
|---|---|
| `select` | A client presents a token or a --profile flag. |
| `resolve` | The hub resolves the profile. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `select` | `selected` |  |
| `selected` | `resolve` | `enforced` |  |

Implemented by:

- `hub/src/profile.ts` (`resolveProfile`, `matchesAny`, `globToRegExp`): Resolves the profile and its capability globs.
- `hub/src/daemon/daemon.ts` (`Daemon`): Binds each client to a profile and enforces it.
- `hub/src/cli/main.ts` (`run`): The --profile flag.
- `hub/src/cli/account.ts` (`resolveAccount`, `writeDefaultAccount`): One notion of the account a client acts as: the flag, then WA_PROFILE, then the selected account, then the human one.
- `hub/src/cli/account-command.ts` (`runAccountCommand`): The wa account select command.

### `account.update` Change what a profile may do

The user wants to widen or narrow a profile: another chat, a longer window, one more field, a draft permission. wa account update changes what was named and leaves the rest as it was, and restarts a running hub so it is enforced right away.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The profile is in force. |
| `edited` | The profiles file was edited. |
| `reloaded` | The hub picked the change up. |

| Action | What it means |
|---|---|
| `edit` | The user changes the profile. |
| `write` | The profiles file is written. |
| `restart` | The hub is restarted. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `edit` | `edited` |  |
| `edited` | `write` | `edited` |  |
| `edited` | `restart` | `reloaded` |  |

Implemented by:

- `hub/src/cli/account.ts` (`updateAccountProfile`, `applyCapabilities`, `validateCapabilities`): Applies the capabilities that were named and validates them before they are written.
- `hub/src/cli/account-command.ts` (`runAccountCommand`, `capabilitiesFrom`): The wa account update command.

### `account.delete` Remove a profile

The user wants to retire a profile and the token that goes with it. wa account delete revokes the tokens of that profile first and only then removes the profile, so no credential outlives the profile it was minted for. The account in use is refused.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The profile exists. |
| `removed` | The profile is gone from the profiles file. |
| `token-revoked` | The tokens of that profile are revoked. |

| Action | What it means |
|---|---|
| `remove` | The user removes the profile. |
| `revoke` | The tokens of that profile are revoked. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `remove` | `removed` |  |
| `removed` | `revoke` | `token-revoked` |  |

Implemented by:

- `hub/src/cli/account.ts` (`removeAccountProfile`, `readAgentTokens`): Removes the profile and reads the tokens that belong to it.
- `hub/src/cli/account-command.ts` (`runAccountCommand`): The wa account delete command: the tokens go first, and the account in use is refused.
- `hub/src/daemon/tokens.ts` (`TokenStore`): Revokes a token so it no longer resolves.

### `account.status` See the state of an account

The user wants to know where an account stands: unpaired, pairing, linked, warming-up or logged-out, next to the health of the connection. wa account status reports that for every account or for one, and the state comes from the hub.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The device is linked and a session exists. |
| `reported` | The state of the accounts is on screen. |

| Action | What it means |
|---|---|
| `ask` | The client asks the hub for the state. |
| `report` | The state is rendered. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `ask` | `reported` |  |
| `reported` | `report` | `reported` |  |

Implemented by:

- `hub/src/cli/account.ts` (`accountState`, `deviceFacts`, `collectAccounts`): Maps the hub's health onto the states the flow model names.
- `hub/src/cli/account-command.ts` (`runAccountCommand`): The wa account status command.
- `hub/src/cli/output.ts` (`renderAccountStatus`): Renders the state and the health next to it.

### `account.status-text` The account's own status

WhatsApp accounts carry a status text, the short line about the person that friends see. wa reads and writes messages; it does not read or set that line, and the sidecar protocol has no method for it.

- Status: **not implemented**
- Reason: `community-use`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The account is linked. |
| `status-set` | The account status is known to WhatsApp. |

| Action | What it means |
|---|---|
| `read` | The user asks for the account status. |
| `set` | The user writes the account status. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `read` | `status-set` |  |
| `linked` | `set` | `status-set` |  |

What is missing:

- The sidecar protocol has no method for the account status, so wa cannot read it.
- wa cannot set the account status either.

### `account.token-lifecycle` Mint and revoke the tokens that act for the user

A user runs wa token create --profile assistant to mint an agent token and hands it to an agent. The token is stored in tokens.json with mode 0600, is bound to its profile and can be revoked. wa token list shows the tokens that exist and wa token revoke takes one away, even while a client is presenting it. The human token cannot be revoked.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `minted` | A token exists for a profile. |
| `in-use` | A client is presenting the token. |
| `revoked` | The token was revoked and no longer resolves. |

| Action | What it means |
|---|---|
| `create` | wa token create, or the hub's token.create. |
| `use` | A client presents the token. |
| `revoke` | wa token revoke, which calls the hub's token.revoke. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `create` | `minted` |  |
| `minted` | `use` | `in-use` |  |
| `in-use` | `revoke` | `revoked` |  |
| `minted` | `revoke` | `revoked` |  |

Implemented by:

- `hub/src/daemon/tokens.ts` (`TokenStore`): Creates, resolves and revokes tokens, and keeps them at mode 0600.
- `hub/src/cli/main.ts` (`run`): The wa token create command.
- `hub/src/cli/account-command.ts` (`runTokenCommand`): The wa token list and wa token revoke commands.
- `hub/src/cli/account.ts` (`readAgentTokens`): Reads the tokens the daemon keeps, without their secrets.
- `hub/src/daemon/daemon.ts` (`Daemon`): The token.create and token.revoke methods of the hub API.

## Daily use

The flows a user runs every day: look at the chats, read, search, send, review the drafts an agent left, watch the events, and work in the terminal UI.

### `daily.status` Check the connection and what is allowed

The user runs wa status to see whether the session is connected, whether this client may send, which profile it acts as, and whether WhatsApp logged the device out. wa sidecar status answers the same for the sidecar itself, and the MCP wa_status tool answers it for an agent.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The user asks for the status. |
| `reported` | The status is on screen. |
| `logged-out` | The status says the device was logged out. |

| Action | What it means |
|---|---|
| `ask` | The client calls the status method. |
| `report` | The status is rendered. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `ask` | `reported` |  |
| `reported` | `report` | `logged-out` | `device-logged-out` |

Implemented by:

- `hub/src/status.ts` (`shapeStatus`): Shapes the status for a client.
- `hub/src/cli/output.ts` (`renderStatus`): Renders the status for a human.
- `hub/src/cli/main.ts` (`run`): The wa status command.
- `hub/src/cli/sidecar-restart.ts` (`sidecarStatus`): wa sidecar status.

### `daily.chat-list` List the chats

The user runs wa chats to see what is there. The hub asks the sidecar for the directory, the sidecar answers with pinned chats first and then the newest ones, and the hub filters the list through the profile of the client. An agent sees aliased chat ids and no preview text unless its profile allows the text field.

- Status: **implemented**
- Reason: `shipped`
- Entity: chat

States and actions:

| State | What it means |
|---|---|
| `unknown` | The directory was never fetched. |
| `listed` | The chats are on screen. |
| `filtered` | The list was filtered by the client profile. |

| Action | What it means |
|---|---|
| `ask` | The client calls the chats method. |
| `filter` | The profile is applied to the list. |

| From | Action | To | Guard |
|---|---|---|---|
| `unknown` | `ask` | `listed` |  |
| `listed` | `filter` | `filtered` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The chats method and the directory cache.
- `hub/src/adapters/wa-sidecar.ts` (`WaSidecar`): Reads the chat list from the sidecar.
- `hub/src/profile.ts` (`canRead`): Filters the list by the profile.
- `hub/src/cli/output.ts` (`renderChats`): Renders the list for a human.

### `daily.read` Read a chat

The user runs wa read on a chat and gets the messages, oldest first, with paging through --before. A profile may limit which chats are readable, how far back the window reaches and which fields a message carries; an agent sees aliased ids and a projected message.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `unknown` | Nothing read yet. |
| `read` | The messages are on screen. |
| `projected` | The messages were projected for an agent profile. |
| `denied` | The profile may not read this chat. |

| Action | What it means |
|---|---|
| `read` | The client calls the read method. |
| `project` | The profile is applied to every message. |
| `deny` | The profile does not cover the chat. |

| From | Action | To | Guard |
|---|---|---|---|
| `unknown` | `read` | `read` |  |
| `read` | `project` | `projected` |  |
| `unknown` | `deny` | `denied` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The read method.
- `hub/src/profile.ts` (`canRead`, `projectMessage`, `parseWindow`): The readable window and the projection.
- `hub/src/cli/output.ts` (`renderMessages`): Renders the messages for a human.

### `daily.search` Search the messages

The user runs wa search for a word or a phrase and gets the messages that contain every word, newest first, optionally inside one chat. The search goes through the same profile rules as reading.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `unknown` | Nothing searched yet. |
| `searched` | The hits are on screen. |
| `denied` | The profile may not read the chat that was named. |

| Action | What it means |
|---|---|
| `search` | The client calls the search method. |
| `deny` | The profile does not cover the chat that was named. |

| From | Action | To | Guard |
|---|---|---|---|
| `unknown` | `search` | `searched` |  |
| `unknown` | `deny` | `denied` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The search method.
- `hub/src/adapters/wa-sidecar.ts` (`WaSidecar`): Asks the sidecar to search.

### `daily.send` Send a message as the human

The user runs wa send, or types in the TUI composer, and the message goes out. Sending is human-only: a request from an agent token is refused. A send also has to pass the sidecar send switch, the warmup window and SendGuard, which spaces the messages out, caps them per minute, keeps quiet hours quiet and can hold a chat back to an allowlist.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The client may try to send. |
| `allowed` | The human is allowed to send. |
| `sent` | The message is out. |
| `denied` | The send was refused. |

| Action | What it means |
|---|---|
| `send` | The client calls the send method. |
| `check` | The policy is checked. |
| `deliver` | The message reached WhatsApp. |
| `refuse` | The policy refused the send. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `send` | `allowed` | `human-client` |
| `linked` | `send` | `denied` | `agent-client` |
| `allowed` | `check` | `allowed` |  |
| `allowed` | `refuse` | `denied` |  |
| `allowed` | `deliver` | `sent` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The send method, and the human-only rule.
- `hub/src/daemon/sendguard.ts` (`SendGuard`, `DEFAULT_SEND_POLICY`): Spacing, jitter, per-minute cap, quiet hours, allowlist.
- `hub/src/adapters/wa-sidecar.ts` (`WaSidecar`): Maps the send onto the sidecar.
- `hub/src/cli/main.ts` (`run`): The wa send command.

### `daily.draft-put` Put a draft in a chat

An agent writes a draft into a chat and a human reviews it later. The draft is stored with the chat, the agent that wrote it, the text and a revision, and it waits for a human. A profile may limit which chats may be drafted in.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `pending` | The draft is waiting for a human. |
| `denied` | The profile may not draft in this chat. |

| Action | What it means |
|---|---|
| `put` | The client calls draft.put. |
| `deny` | The profile does not allow drafting here. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `put` | `pending` |  |
| `linked` | `deny` | `denied` |  |

Implemented by:

- `hub/src/drafts.ts` (`DraftStore`, `DraftDenied`): Stores the drafts and enforces the profile.
- `hub/src/daemon/daemon.ts` (`Daemon`): The draft.put method.
- `hub/src/cli/main.ts` (`run`): The wa draft put command.

### `daily.draft-list` List the drafts waiting for review

The user runs wa draft list to see what is waiting, optionally for one chat. The list shows the chat, the agent, the text and whether a newer message has arrived since the draft was written, which makes the draft stale.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `listed` | The pending drafts are on screen. |
| `stale-flagged` | A draft is marked stale because a newer message arrived. |

| Action | What it means |
|---|---|
| `list` | The client calls draft.list. |
| `stale-check` | A newer message is compared with the draft. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `list` | `listed` |  |
| `listed` | `stale-check` | `stale-flagged` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The draft.list method.
- `hub/src/cli/output.ts` (`renderDrafts`): Renders the drafts for a human.
- `hub/src/tui/model.ts` (`normalizeDraft`): The draft shape the TUI draws.

### `daily.draft-discard` Throw a draft away

The user runs wa draft discard, or presses the discard key in the TUI, and the draft is dropped without being sent. A draft that was already sent cannot be discarded.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `discarded` | The draft is gone. |
| `not-found` | There was no such draft. |

| Action | What it means |
|---|---|
| `discard` | The client calls draft.discard. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `discard` | `discarded` |  |
| `linked` | `discard` | `not-found` | `unknown-draft` |

Implemented by:

- `hub/src/drafts.ts` (`DraftStore`): Drops the draft.
- `hub/src/daemon/daemon.ts` (`Daemon`): The draft.discard method.
- `hub/src/cli/main.ts` (`run`): The wa draft discard command.

### `daily.draft-approve` Review a draft and send it

A draft is only ever sent by a human. The user opens the draft in the TUI, edits the text if they want and approves it, and wa sends it through the same policy a normal send goes through. The draft can also have gone stale in the meantime, which is shown but does not block the approval.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `pending` | The draft is waiting for a human. |
| `reviewing` | The human is reading it in the TUI. |
| `approved` | The human approved it and it was sent. |
| `sent` | The message reached WhatsApp. |
| `stale` | A newer message arrived before the approval. |

| Action | What it means |
|---|---|
| `review` | The human opened the draft. |
| `approve` | The human approved the draft. |
| `deliver` | The message reached WhatsApp. |
| `stale-check` | A newer message is compared with the draft. |

| From | Action | To | Guard |
|---|---|---|---|
| `pending` | `review` | `reviewing` |  |
| `reviewing` | `stale-check` | `stale` |  |
| `reviewing` | `approve` | `approved` |  |
| `approved` | `deliver` | `sent` |  |
| `stale` | `approve` | `approved` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The draft.approve method, human-only.
- `hub/src/drafts.ts` (`DraftStore`): Marks the draft approved and records the history.
- `hub/src/tui/main.ts` (`createTui`): The review and approve keys in the TUI.

### `daily.watch` Watch the events as they happen

The user runs wa watch and gets one JSON object per line: every message, every mention, every reaction and the draft events, until they interrupt it. The TUI gets the same events over the same subscription.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `subscribed` | The client is subscribed to the events. |
| `streaming` | Events are arriving. |
| `dropped` | The connection dropped and is being retried. |
| `stopped` | The user interrupted the watch. |

| Action | What it means |
|---|---|
| `subscribe` | The client subscribes. |
| `event` | An event arrived. |
| `drop` | The subscription dropped. |
| `stop` | The user interrupted. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `subscribe` | `subscribed` |  |
| `subscribed` | `event` | `streaming` |  |
| `streaming` | `event` | `streaming` |  |
| `streaming` | `drop` | `dropped` |  |
| `dropped` | `subscribe` | `subscribed` |  |
| `streaming` | `stop` | `stopped` |  |
| `subscribed` | `stop` | `stopped` |  |

Implemented by:

- `hub/src/daemon/daemon.ts` (`Daemon`): The subscribe method and the event fan-out.
- `hub/src/adapters/wa-sidecar.ts` (`WaSidecar`): The event connection with backoff.
- `hub/src/cli/main.ts` (`run`): The wa watch command.

### `daily.tui-session` Work in the terminal UI

The user runs wa tui and gets the three-pane interface: the chat list, the transcript and the composer, with vim-like keys, mouse and trackpad scrolling, a help dialog and eight languages. The composer sends as the human, and the draft pane shows what an agent wrote.

- Status: **implemented**
- Reason: `shipped`
- Entity: chat

States and actions:

| State | What it means |
|---|---|
| `linked` | The user started wa tui. |
| `list` | The chat list has the focus. |
| `thread` | A chat is open and the transcript has the focus. |
| `composer` | The composer has the focus. |
| `help` | The help dialog is open. |
| `confirm` | A confirmation is waiting. |

| Action | What it means |
|---|---|
| `open` | The user opened a chat. |
| `compose` | The user started typing. |
| `send` | The user sent the message. |
| `help` | The user asked for help. |
| `confirm` | The user asked for a confirmation. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `open` | `list` |  |
| `list` | `open` | `thread` |  |
| `thread` | `compose` | `composer` |  |
| `composer` | `send` | `thread` |  |
| `list` | `help` | `help` |  |
| `thread` | `help` | `help` |  |
| `composer` | `help` | `help` |  |
| `help` | `open` | `list` |  |
| `thread` | `confirm` | `confirm` |  |
| `confirm` | `open` | `list` |  |

Implemented by:

- `hub/src/tui/main.ts` (`runTui`, `createTui`, `layoutFor`): The TUI itself.
- `hub/src/tui/keymap.ts` (`ACTIONS`): The key bindings.
- `hub/src/tui/view.ts` (`drawStatusBar`, `transcriptRows`): The drawing.
- `hub/src/tui/i18n/index.ts`: The translations.

### `daily.tui-preview` Look at the TUI without a WhatsApp account

Someone who wants to see what the TUI looks like, or wants to work on it, runs the fixture preview. It serves a recorded chat to the real TUI in a browser, with no sidecar, no session and no network, so it can never touch a real account.

- Status: **implemented**
- Reason: `shipped`
- Entity: chat

States and actions:

| State | What it means |
|---|---|
| `linked` | The preview server is not running. |
| `serving` | The preview server serves the fixture. |
| `viewing` | The TUI is open in a browser. |

| Action | What it means |
|---|---|
| `start` | The preview server starts. |
| `view` | A browser loads the page. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `start` | `serving` |  |
| `serving` | `view` | `viewing` |  |

Implemented by:

- `hub/scripts/tui-web.ts`: The preview server.
- `hub/test/tui/fixture.ts` (`fixtureOptions`): The recorded chat the preview serves.

## Agent use

The surface an agent gets. The rule that shapes all of it: an agent reads and drafts, and a human sends.

### `agent.mcp` Read and draft through the MCP server

The user points their agent at wa mcp over stdio. The server exposes seven tools: wa_status, wa_chats, wa_read, wa_search, wa_draft_put, wa_draft_list and wa_draft_discard. There is deliberately no send tool and no approve tool: the agent prepares, the human sends.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The MCP client started wa mcp. |
| `handshaken` | The protocol handshake is done. |
| `listed` | The tools are known to the client. |
| `serving` | The client is calling the tools. |

| Action | What it means |
|---|---|
| `initialize` | The client sends initialize. |
| `tools-list` | The client asks for the tools. |
| `tools-call` | The client calls a tool. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `initialize` | `handshaken` |  |
| `handshaken` | `tools-list` | `listed` |  |
| `listed` | `tools-call` | `serving` |  |
| `serving` | `tools-call` | `serving` |  |

Implemented by:

- `hub/src/cli/mcp.ts` (`TOOLS`, `serveStdio`, `handleRequest`, `runMcp`): The MCP server and its tools.
- `hub/src/cli/main.ts` (`run`): The wa mcp command.

### `agent.token` Give an agent its own credential

An agent should not hold the human's token. The user mints a token for a profile, and that token carries the profile's capabilities: which chats, how far back, which fields, and no sending at all.

- Status: **implemented**
- Reason: `shipped`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The hub is running. |
| `minted` | A token exists for the agent profile. |
| `in-use` | The agent is using it. |
| `revoked` | The token was revoked. |

| Action | What it means |
|---|---|
| `mint` | wa token create --profile assistant. |
| `use` | The agent presents the token. |
| `revoke` | The token is revoked. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `mint` | `minted` |  |
| `minted` | `use` | `in-use` |  |
| `in-use` | `revoke` | `revoked` |  |
| `minted` | `revoke` | `revoked` |  |

Implemented by:

- `hub/src/daemon/tokens.ts` (`TokenStore`): Mints and stores the token.
- `hub/src/daemon/daemon.ts` (`Daemon`): Resolves the token to a profile and enforces it.
- `hub/src/cli/main.ts` (`run`): The wa token create command.

### `agent.read-only-boundary` Keep the agent out of the send path

An agent may read what its profile allows, draft into what its profile allows, and nothing else. Sending and approving are human-only in the hub, so the agent cannot reach them through the CLI, the MCP server or the hub API, and the chats it cannot see never leave the hub: they are aliased and projected instead.

- Status: **implemented**
- Reason: `shipped`
- Entity: message

States and actions:

| State | What it means |
|---|---|
| `linked` | The agent is connected with its token. |
| `scoped` | Every request is checked against the profile. |
| `read-only` | Sending and approving are refused. |
| `aliased` | Chat ids and senders are aliased on the way out. |

| Action | What it means |
|---|---|
| `request` | The agent calls a method. |
| `check` | The profile is checked. |
| `deny-send` | A send was refused. |
| `alias` | The answer is aliased and projected. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `request` | `scoped` |  |
| `scoped` | `check` | `scoped` |  |
| `scoped` | `alias` | `aliased` |  |
| `scoped` | `deny-send` | `read-only` |  |

Implemented by:

- `hub/src/profile.ts` (`canRead`, `canDraft`, `makeAliaser`): The capability checks and the aliasing.
- `hub/src/daemon/daemon.ts` (`Daemon`): Refuses send and approve for anything but a human client.
- `hub/src/cli/mcp.ts` (`TOOLS`): Exposes no send or approve tool.

## Runtime lifecycle

The processes behind the product: the hub daemon and the Go sidecar that owns the WhatsApp connection, and what happens when one of them is not there.

### `runtime.hub-start` Start the hub daemon

The user runs wa daemon start, or a command that needs the hub starts it on the way. The daemon binds a loopback port and publishes the endpoint and the transport token in a file at mode 0600 inside a 0700 directory, creates the human token on first start and keeps the session, the profiles and the drafts.

- Status: **implemented**
- Reason: `shipped`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `linked` | The daemon is not running. |
| `starting` | The daemon process is starting. |
| `listening` | The published endpoint accepts clients. |
| `failed` | The daemon did not come up. |

| Action | What it means |
|---|---|
| `start` | wa daemon start, or an implicit start. |
| `listen` | The endpoint is bound and published. |
| `fail` | The daemon gave up. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `start` | `starting` |  |
| `starting` | `listen` | `listening` |  |
| `starting` | `fail` | `failed` |  |

Implemented by:

- `hub/src/cli/daemon.ts` (`runDaemon`, `startDetached`, `ensureHub`, `restartDaemon`): Starts the daemon and waits for the endpoint. The same module also implements the restart verb, which starts a new daemon with the same helper.
- `hub/src/daemon/main.ts` (`main`): The daemon entry point.

### `runtime.hub-stop` Stop the hub daemon

The user runs wa daemon stop and the daemon exits, taking the sidecar it started with it. wa refuses to signal a process that is not its own daemon: the pid has to be a wa binary or the Node development entrypoint, so a stale pid file cannot make wa kill something else.

- Status: **implemented**
- Reason: `shipped`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `listening` | The daemon is running. |
| `verifying` | The pid file is being checked against the process. |
| `stopping` | The stop signal was sent. |
| `stopped` | The daemon is gone. |
| `refused` | The pid was not a wa daemon, so nothing was signalled. |

| Action | What it means |
|---|---|
| `stop` | wa daemon stop. |
| `verify-pid` | The pid file is checked against the process. |
| `exit` | The daemon exited. |

| From | Action | To | Guard |
|---|---|---|---|
| `listening` | `stop` | `verifying` |  |
| `verifying` | `verify-pid` | `stopping` | `pid-is-wa` |
| `verifying` | `verify-pid` | `refused` | `pid-not-wa` |
| `stopping` | `exit` | `stopped` |  |

Implemented by:

- `hub/src/cli/daemon.ts` (`runDaemon`, `stopOwnedDaemon`, `processCommand`, `processExecutable`, `isWaDaemonArgv`): Checks the pid before signalling anything. The stop path and the restart path share stopOwnedDaemon, so both refuse a pid that is not wa's own daemon.

### `runtime.hub-status` Ask whether the hub is running

The user runs wa daemon status to see whether the published endpoint answers and, if it does, where it lives and which pid serves it.

- Status: **implemented**
- Reason: `shipped`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `linked` | The status was asked for. |
| `probing` | The endpoint is being probed. |
| `running` | The endpoint answers. |
| `stopped` | The endpoint does not answer. |

| Action | What it means |
|---|---|
| `status` | wa daemon status. |
| `probe` | The endpoint is probed. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `status` | `probing` |  |
| `probing` | `probe` | `running` |  |
| `probing` | `probe` | `stopped` | `endpoint-silent` |

Implemented by:

- `hub/src/cli/daemon.ts` (`runDaemon`, `probe`, `restartDaemon`): Probes the endpoint. The same module also implements the restart verb, which reports the old pid, the new pid and how to check the result.

### `runtime.daemon-restart` Restart the hub daemon

The user runs wa daemon restart and wa stops the daemon it owns and starts a new one. The ownership evidence is the pid file plus the command line of that pid, so a pid wa cannot prove is its own daemon is never signalled: the command says so, prints how to stop it by hand, and starts no second daemon. When no daemon is running the restart is a start, not an error. The session, the token and the profile are not touched, and the command reports the old pid, the new pid and how to check the result.

- Status: **implemented**
- Reason: `shipped`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `not-running` | No daemon is running. |
| `running` | The daemon is running. |
| `verifying` | The pid file is being checked against the process. |
| `refused` | The pid was not a wa daemon, so nothing was signalled and no new daemon was started. |
| `stopping` | The stop signal was sent to the old daemon. |
| `starting` | The new daemon process is starting. |
| `failed` | The new daemon did not come up. |

| Action | What it means |
|---|---|
| `restart` | wa daemon restart. |
| `verify-pid` | The pid file is checked against the process. |
| `exit` | The old daemon exited. |
| `probe` | The endpoint of the new daemon is probed. |

| From | Action | To | Guard |
|---|---|---|---|
| `not-running` | `restart` | `starting` |  |
| `running` | `restart` | `verifying` |  |
| `verifying` | `verify-pid` | `stopping` | `pid-is-wa` |
| `verifying` | `verify-pid` | `refused` | `pid-not-wa` |
| `stopping` | `exit` | `starting` |  |
| `starting` | `probe` | `running` |  |
| `starting` | `probe` | `failed` | `endpoint-silent` |

Implemented by:

- `hub/src/cli/daemon.ts` (`restartDaemon`, `stopOwnedDaemon`, `startDetached`, `runDaemon`): The restart verb: it stops the daemon wa owns, starts a new one and reports both pids.
- `hub/src/cli/main.ts` (`run`): The wa daemon restart dispatch.

### `runtime.sidecar-start` Start the sidecar

The sidecar is the Go process that owns the WhatsApp connection. The hub starts one when it needs it, and wa sidecar start starts one on its own. The binary is extracted from the payload embedded in the wa binary and checksum-checked before it runs.

- Status: **implemented**
- Reason: `shipped`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `linked` | The sidecar is not running. |
| `extracting` | The sidecar binary is written out of the payload. |
| `starting` | The sidecar process is starting. |
| `running` | The sidecar endpoint answers. |
| `already-running` | Something was already serving the endpoint. |

| Action | What it means |
|---|---|
| `start` | wa sidecar start, or the hub starting one. |
| `extract` | The payload is extracted and checked. |
| `spawn` | The process is started. |
| `probe` | The endpoint is probed. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `start` | `extracting` |  |
| `extracting` | `extract` | `starting` |  |
| `starting` | `spawn` | `running` |  |
| `starting` | `probe` | `already-running` |  |
| `linked` | `probe` | `already-running` |  |

Implemented by:

- `hub/src/sidecar/supervisor.ts` (`spawnSidecar`, `extractSidecar`, `sidecarBinaryPath`): Extracts and starts the sidecar.
- `hub/src/cli/sidecar.ts` (`ensureSidecar`, `startSidecar`): The wa sidecar start command.

### `runtime.sidecar-stop` Stop the sidecar

The user runs wa sidecar stop and wa stops the sidecar it owns: the process in the pid file, and only when that process is a wa sidecar on our endpoint. A sidecar that belongs to another installation is reported and left alone, because wa never signals a process it did not start.

- Status: **partial**
- Reason: `stability`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `running` | The sidecar endpoint answers. |
| `refused` | The stop was refused because the sidecar belongs to another installation. |
| `stopped` | The sidecar is gone. |

| Action | What it means |
|---|---|
| `stop` | wa sidecar stop. |
| `hub-stop` | The hub daemon is stopped. |

| From | Action | To | Guard |
|---|---|---|---|
| `running` | `stop` | `stopped` |  |
| `running` | `stop` | `refused` | `sidecar-not-ours` |
| `running` | `hub-stop` | `stopped` |  |

Implemented by:

- `hub/src/cli/sidecar.ts` (`stopSidecar`): Stops the sidecar in the pid file, and only that one.
- `hub/src/sidecar/supervisor.ts` (`spawnSidecar`): The handle the hub uses to stop the sidecar it started.

What is missing:

- A sidecar wa did not start cannot be stopped by the command: the pid file has to name it and it has to serve our endpoint, otherwise wa reports it and leaves the process alone.

### `runtime.sidecar-status` Ask the sidecar how it is doing

The user runs wa sidecar status and gets the endpoint path, whether the sidecar is running, which process serves it and what the sidecar reports about itself. When the endpoint is busy the status says so rather than pretending.

- Status: **implemented**
- Reason: `shipped`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `linked` | The status was asked for. |
| `running` | The sidecar answers. |
| `stopped` | The sidecar is not running. |
| `busy` | The endpoint is busy with another client. |

| Action | What it means |
|---|---|
| `status` | wa sidecar status. |
| `probe` | The endpoint is probed. |
| `ask` | The sidecar is asked for its status. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `status` | `stopped` |  |
| `linked` | `probe` | `running` |  |
| `running` | `ask` | `running` |  |
| `running` | `ask` | `busy` | `endpoint-busy` |

Implemented by:

- `hub/src/cli/sidecar-restart.ts` (`sidecarStatus`): The wa sidecar status command.
- `hub/src/adapters/wa-sidecar.ts` (`WaSidecar`): Asks the sidecar for its status.

### `runtime.sidecar-restart` Restart the sidecar

The user runs wa sidecar restart when the sidecar is wedged: wa stops the sidecar it owns, starts the binary again, asks the new process for its health on the endpoint, and puts the old binary back when the new one does not come up. A sidecar that belongs to another installation is reported and never signalled.

- Status: **partial**
- Reason: `stability`
- Entity: daemon

States and actions:

| State | What it means |
|---|---|
| `running` | The sidecar is running. |
| `refused` | The restart was refused because the sidecar belongs to another installation. |
| `stopping` | The sidecar is asked to stop. |
| `stopped` | The sidecar is gone. |
| `restarting` | A new sidecar is starting. |
| `restarted` | The new sidecar answers. |
| `failed` | The new sidecar did not come up. |
| `restored` | The backed up binary is back in place. |

| Action | What it means |
|---|---|
| `restart` | wa sidecar restart. |
| `stop` | The sidecar process is stopped. |
| `start` | A sidecar process is started. |
| `verify` | The new sidecar is asked for its health on the endpoint. |
| `rollback` | The backed up binary is put back. |

| From | Action | To | Guard |
|---|---|---|---|
| `running` | `restart` | `stopping` |  |
| `running` | `restart` | `refused` | `sidecar-not-ours` |
| `stopping` | `stop` | `stopped` |  |
| `stopped` | `start` | `restarting` |  |
| `restarting` | `verify` | `restarted` |  |
| `restarting` | `verify` | `failed` | `verification-failed` |
| `failed` | `rollback` | `restored` |  |
| `restored` | `start` | `restarting` |  |

Implemented by:

- `hub/src/cli/sidecar-restart.ts` (`restartSidecar`, `verify`): Stop, start, verify and roll back.
- `hub/src/cli/main.ts` (`run`): The wa sidecar restart command.

What is missing:

- The sidecar in this repo does not answer the health method yet, so the verification after a restart only knows whether the sidecar is connected, not which state it is in.
- The rollback has something to restore only when a different binary was installed; a restart with the same binary reports the failure and leaves the binary in place.

### `runtime.logged-out-device` Notice that the device was logged out

WhatsApp can log the device out on its own. wa notices: the status method reports logged_out, wa status and wa doctor say so, and both tell the user what to do about it. Nothing else happens by itself, because wa never re-pairs.

- Status: **partial**
- Reason: `stability`
- Entity: account

States and actions:

| State | What it means |
|---|---|
| `linked` | The device is linked. |
| `logged-out` | WhatsApp logged the device out. |
| `reported` | wa told the user, in every surface that shows status. |

| Action | What it means |
|---|---|
| `poll-status` | A client asked for the status. |
| `report` | The logout message was shown. |

| From | Action | To | Guard |
|---|---|---|---|
| `linked` | `poll-status` | `logged-out` | `sidecar-says-logged-out` |
| `logged-out` | `report` | `reported` |  |

Implemented by:

- `hub/src/status.ts` (`LOGGED_OUT_MESSAGE`, `LOGGED_OUT_ACTION`): The message and the way out.
- `hub/src/daemon/daemon.ts` (`Daemon`): Reports logged_out in the status method.
- `hub/src/onboard/doctor.ts` (`deviceCheck`): The device check.
- `hub/src/cli/mcp.ts` (`TOOLS`): The wa_status tool reports it to an agent.

What is missing:

- wa only reports the logout when a client asks for the status: nothing watches for it in the background.
- The recovery is a manual unlink on the phone plus a manual wa pair, because wa never re-pairs by itself.
