# Release blocker observability, 2026-12-17

## Scope

This pass adds evidence and diagnosis only. It does not change transcript navigation, capability exposure, daemon acceptance, unknown-command dispatch, send-policy construction, draft construction, or message projection behavior.

One type-only diagnostic enabler was necessary in `hub/src/tui/view.ts`: `hintParts` now accepts `Partial<Record<ActionId, string[]>>`. The footer intentionally probes the display key `tab`, which is not an `ActionId`; Node returned `undefined` and used the existing fallback, while native compilation threw `record has no key` before the first frame. No lookup, fallback, keymap, or action logic changed.

The final host build records 12 warnings: four SC6014, seven SC6001, and one SC6101. The three original SC6014 sites and three SC6001 transcript sites are the release-blocker warnings. The partial `hintParts` parameter adds four SC6001 conversion warnings and one SC6014 warning at its call sites in `view.ts`. These five enabler warnings are included in the raw log and parsed artifact, and the corrective plan removes their cause with the footer lookup cleanup.

## Evidence index

All generated evidence is under the gitignored `.release-evidence/` directory.

| Artifact | Evidence |
| --- | --- |
| `build.raw.log`, `build.json`, `scriptc-warnings.json` | Complete host build output, exact warning text, source excerpt, file/line/column, source/target types where emitted, native key order, and hint |
| `copy-semantics-build.raw.log`, `copy-semantics.json` | Independent wide-object to narrow-interface identity and mutation probe under Node and native scriptc |
| `key-order-build.raw.log`, `policy-key-order-build.raw.log`, `policy-key-order-source.ts`, `key-order.json` | Runtime key-order comparison for the exact extracted `sendPolicyFromEnv` source, `DraftStore.put`, and `projectMessage` |
| `capability-contract.json` | Sidecar dispatch methods, `NetworkCapabilities`, live fake-sidecar adapter output, documentation lines, and test expectations |
| `pid-validation.json` | Controlled process command lines, current acceptance decisions, child sidecars, and cleanup |
| `unknown-command.json` | Before/after file, socket, pid, database, extracted-sidecar, and process state plus cleanup |
| `tui-node-oracle.json` | Node-tested cursor, marker row, offset, and full screens for the same synthetic fixture |
| `tui-native.ndjson`, `tui-native.raw.ansi`, `tui-native.json` | Compiled-binary PTY keys, frames, inferred cursor/offset state, screen observations, Node comparison, and cleanup |
| `summary.json` | End-to-end step results, durations, binary, and isolation roots |

The reusable entry point is `node scripts/release-diagnostics.mjs`. Individual probes can be rerun with `--step`.

## Findings and root causes

### 1. Native SC6001 transcript behavior: proved

The independent probe in `scripts/release-diagnostics/copy-semantics.ts` proves the compiler mechanism without wa code. Under Node, the wide and narrowed names are identical and intercepting `scroll` changes both observations to `application`. Under native scriptc, the names are not identical and both retain the original `viewport` handler. The two SC6001 warnings identify both narrowing conversions and the detached `scroll` write.

The product build has three original SC6001 sites in `hub/src/tui/main.ts`: assignment of `TranscriptRow[]` to the narrower `transcriptLines`, assignment of the real ScrollArea API to `TranscriptScrollApi`, and passing that API to `interceptTranscriptKeys`. The compiler explicitly reports that the `scroll` write reaches only one object. The four additional SC6001 sites in `view.ts` come from the diagnostic partial-bindings conversion described above.

The compiled interactive trace proves the user-visible result. After Enter and a native-only Tab to focus the transcript, Vim `k` and `j` match the Node oracle exactly and establish that application cursor movement works. The first Up leaves cursor `c_team-m46` unchanged and moves the viewport from offset 123 to 122; Node moves to `c_team-m45` at offset 123. The second Up moves native to offset 121 and the cursor marker leaves the viewport; Node moves to `c_team-m44` at offset 123. Down scrolls the native viewport rather than performing the Node cursor movement. `nativeViewportOnlyScrollConfirmed` is `true` and `vimControlMatchesNode` is `true`.

This proves both the copy-semantics mechanism and the resulting focused-component routing behavior. It is not an ANSI rendering false positive: the offsets are inferred by aligning all 23 transcript rows against known synthetic `TranscriptRow` data, and the Vim controls match exactly.

### SC6014 key-order warnings

The host build records the three original SC6014 warnings: conditional send-policy assignment in `hub/src/daemon/main.ts`, draft spread/update construction in `hub/src/drafts.ts`, and conditional message projection in `hub/src/profile.ts`. A fourth SC6014 at `hub/src/tui/view.ts:325` comes from the diagnostic partial-bindings conversion and is not an additional product state-construction site.

The runtime key-order probe separates the conservative compiler warning from two observed divergences. The exercised full-field send-policy shape has identical Node/native keys: `minIntervalS, jitterS, maxPerMinute, quietHours, allowlistFile`. No policy key-order divergence was observed, consistent with its assignments already following declaration order.

Draft key order is proved different. After creating a draft without optional fields and updating it with `note` before `replyTo`, Node emits `id, chat, agent, text, state, revision, createdAt, updatedAt, history, note, replyTo`; native emits `id, chat, agent, text, replyTo, note, state, revision, createdAt, updatedAt, history`. `draftKeyOrderDiffers` is `true`.

Projection key order is also proved different. Node emits `id, time, text, sender, media`; native emits `id, text, time, sender, media`. `projectionKeyOrderDiffers` is `true`. Semantic values match in both probes; the divergence is key creation/enumeration order.

### 2. Missing compiled-artifact interactive evidence: resolved

`scripts/release-diagnostics/pty-driver.py` allocates a real pseudo-terminal using Python's standard library. `scripts/release-diagnostics/native-tui.mjs` drives the compiled `wa tui` against `scripts/release-diagnostics/fake-hub.ts`, interprets synchronized ANSI frames, emits key/frame/observation NDJSON, retains raw ANSI, and compares native behavior with the existing Node controller harness.

The harness requires no real WhatsApp session, no manually operated terminal, and no default socket or state. It is reusable as the post-fix native regression smoke. macOS `/usr/bin/script` was not suitable because it rejected piped stdin with `tcgetattr/ioctl: Operation not supported on socket`; the owned PTY driver avoids that limitation.

### 3. False schedule capability: proved

`capability-contract.json` parses nine sidecar methods: `chats`, `mark_read`, `mark_unread`, `messages`, `pair`, `reply`, `search`, `send`, and `status`. There is no `schedule` dispatch method.

`NetworkCapabilities` declares `schedule`, and the real adapter returns `schedule: true` when a fake sidecar reports `send_allowed: true`. `docs/ARCHITECTURE.md` says scheduled sends do not exist, `docs/SIDECAR.md` says `send_allowed` maps to schedule, and `hub/test/adapters/wa-sidecar.test.ts` encodes `schedule: true`. The adapter capability is therefore unsupported by the protocol and contradicted by the architecture document.

### 4. Weak pid validation and unknown-command side effects: proved

The controlled pid matrix rejects unrelated `/bin/sleep 10` but accepts the non-wa Node fixture whose exact argv ends in `daemon run`. It also accepts the actual compiled daemon and Node development daemon, whose sockets and isolated child sidecars were observed. All spawned processes were stopped and the artifact records post-cleanup state.

The weakness is in `looksLikeWaDaemon` in `hub/src/cli/daemon.ts`: it checks only for `daemon` and a run-shaped token. It does not verify the executable or development entrypoint. A stale pid file naming an unrelated process with run-shaped argv can therefore pass the guard before `process.kill`.

The unknown-command trace exits 1 with `unknown command`, but only after creating `state/wa/bin/<hash>/wa-sidecar`, `state/session.db` and metadata files, `state/wa/hub.pid`, tokens and logs, both Unix sockets, a compiled daemon, and its sidecar child. The before snapshot has only the harness's empty isolation directories. `rejectionAfterEnsureHubSideEffects` is `true`.

The ordering in `hub/src/cli/main.ts` is direct: `ensureHub()` runs before the hub command switch and its default unknown-command error. `clientFor` and the switch cannot reject the typo until after auto-start.

## Risk-ordered corrective plan

### Priority 0: process safety and side-effect-free rejection

1. In `hub/src/cli/daemon.ts`, replace substring acceptance with executable and argv identity validation. Compare the running executable identity with this compiled wa binary, or with the allowed Node executable plus the resolved `hub/src/cli/main.ts` development entrypoint. Require exact `daemon run` arguments. Refuse null, ambiguous, relative-mismatched, or unreadable identities. Keep `runDaemon stop` from signalling a process that fails this validation.
2. Add pure argv/executable tests in `hub/test/cli/daemon.test.ts` and retain controlled integration coverage through `pid-validation.json`. Cover sleep, non-wa `daemon run`, wa-like renamed binaries, compiled wa, Node development wa, `daemon status`, missing command data, and stale/recycled pids.
3. In `hub/src/cli/main.ts`, define the set of hub-backed commands and reject an unrecognized command before `ensureHub()` and before creating a hub client. Preserve the existing early paths for help, daemon, TUI, MCP, pair, doctor, sidecar, migrate, and import.
4. Add an isolated unknown-command regression to `hub/test/cli/cli.test.ts`. Set all HOME/XDG/WA paths explicitly, use `WA_AUTOSTART=1`, and assert no daemon, extracted sidecar, pid file, socket, token, log, or session database is created.

Proof: the non-wa matrix row changes to `accepted: false`, compiled and Node development rows remain `true`, no controlled processes remain, and `unknown-command.json` shows identical pre/post empty isolation state with `rejectionAfterEnsureHubSideEffects: false`.

### Priority 1: native transcript identity and cursor behavior

1. In `hub/src/tui/main.ts`, type `transcriptLines` as `TranscriptRow[]` and import that type from `hub/src/tui/view.ts`.
2. Make `TranscriptScrollApi` retain the complete real ScrollArea API layout, including `total`, `isAtEnd`, and `wheel`. Do not add an optional `wrapped` property to that object, because the extra slot itself causes a layout conversion. Use controller-local interception state instead of mutating an API flag.
3. Keep the existing `api.scroll` wrapper as the application-first key route, but ensure both assignments and the interception call use the full API type with no structural narrowing conversion.
4. In `hub/src/tui/view.ts`, replace display-only `hint("tab", ...)` probes with the real `next_pane` action so remapped keys render correctly and native record access does not depend on a missing-key fallback. Retain or remove the diagnostic partial type only after this cleanup is verified.
5. Keep all existing tests in `hub/test/tui/ux-select-copy.test.ts` and add focused full-API identity coverage where useful. The mandatory regression is the compiled PTY smoke, not another Node-only assertion.

Proof: the product build has no SC6001 warning for `hub/src/tui/main.ts`; native Vim controls still match; native Up/Down cursor IDs, marker rows, and offsets match `tui-node-oracle.json`; `nativeViewportOnlyScrollConfirmed` becomes `false`; and no fixture or real hub processes remain.

### Priority 2: canonical key construction and SC6014 removal

1. In `hub/src/daemon/main.ts`, build the partial send policy with one canonical object literal and conditional spreads in `SendPolicy` declaration order. Do not insert explicit `undefined` values that would override `DEFAULT_SEND_POLICY` when spread into `SendGuard`.
2. In `hub/src/drafts.ts`, construct both new and updated pending drafts in one canonical field order: `id`, `chat`, `agent`, `text`, optional `replyTo`, optional `note`, `state`, `revision`, `createdAt`, `updatedAt`, `history`. Preserve absent optional keys and existing history/revision semantics.
3. In `hub/src/profile.ts`, return one object literal with conditional spreads in `AgentMessage` order: `id`, `text`, `time`, `sender`, `media`. Preserve read-field permissions and absent fields.
4. Add Node assertions for `Object.keys` and JSON round trips in the existing daemon, draft, and profile tests. Cover empty and partial policy environments, drafts created without optional fields then updated with reversed `note`/`replyTo` input, and projections with `time` and `text` enabled.

Proof: all three comparisons in `key-order.json` report matching Node/native arrays, and the product build has no SC6014 warnings. Semantic values and permission filtering remain unchanged.

### Priority 3: truthful capability contract

1. Remove `schedule` from `NetworkCapabilities` in `hub/src/ports.ts` and from `WaSidecar.status()` in `hub/src/adapters/wa-sidecar.ts`, since neither the port nor sidecar protocol implements scheduled sending.
2. Update `hub/test/adapters/wa-sidecar.test.ts` and `hub/test/daemon/helpers.ts` to assert that no schedule capability is exposed. Update `docs/SIDECAR.md` to map `send_allowed` only to `send` and `reply`, retaining `markRead` as always available. Keep `docs/ARCHITECTURE.md` as the truthful protocol statement.
3. If compatibility requires retaining a schedule field instead, it must always be `false` and the reason must be documented; removing it is cleaner because no `NetworkPort.schedule` operation exists.

Proof: `capability-contract.json` has no declared or emitted schedule capability, no documentation or test claims `send_allowed` enables scheduling, and all existing send/reply/markRead behavior remains unchanged.

## Verification gate for the fix pass

Run the complete isolated hub and sidecar suites, the host build, and `node scripts/release-diagnostics.mjs`. Require zero test failures, no SC6001/SC6014 product warnings, matching key-order probes, matching compiled TUI oracle comparisons, truthful capabilities, strict pid decisions, side-effect-free unknown rejection, and empty process-cleanup arrays. Repeat default-path existence checks without reading any state contents.

## Remaining limits

Evidence is from the host macOS arm64 build only; Linux and cross-compiled artifacts still need the same diagnostics.

The ANSI screen interpreter is validated at 120 columns by 30 rows against the synthetic fixture. Narrow layouts, resize, mouse input, and real terminal variations remain separate coverage.

No real WhatsApp pairing, connection, send, or live/default state access is part of this evidence.

SC6101 is retained as a performance warning and is not one of the four semantic release blockers.
