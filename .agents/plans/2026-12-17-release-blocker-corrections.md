# Release blocker corrections, 2026-12-17

Date: 2026-12-17. Branch: `agent/release-single-binary`. Follow-up to `2026-12-17-release-blocker-observability.md`.

## Scope

This pass fixes the four blockers proved by `node scripts/release-diagnostics.mjs`: weak daemon pid acceptance, unknown commands starting the hub before rejection, native TUI arrow keys scrolling the viewport instead of moving the transcript cursor, and draft/projection key-order divergence between Node and the native binary. It also removes the unsupported `schedule` capability.

## What changed

### Daemon identity and unknown-command rejection

`looksLikeWaDaemon` in `hub/src/cli/daemon.ts` now checks the live OS executable as well as the exact argument vector. On Linux it reads `/proc/<pid>/exe` with `realpathSync`; on macOS it reads the executable path from `lsof -a -p <pid> -d txt -Fn`. `isWaDaemonArgv` accepts only `[waBinary, "daemon", "run"]` or `[nodeBinary, resolvedHubMainTs, "daemon", "run"]`, comparing canonical paths. Missing, relative, unreadable, or mismatched executables and extra or reordered arguments are refused, so a stale pid file cannot make `wa daemon stop` signal an unrelated process. `pidValidation()` in `scripts/release-diagnostics/processes.mjs` passes the compiled artifact path explicitly because the diagnostic runner itself executes under Node.

`hub/src/cli/main.ts` validates hub-backed commands against `HUB_COMMANDS` before `ensureHub()` and `clientFor(flags)`. Early commands (`help`, `daemon`, `tui`, `mcp`, `pair`, `doctor`, `sidecar`, `migrate`, `import`) keep their existing dispatch. An unknown command exits 1 without creating a socket, pid file, token, log, extracted sidecar, or session database, even with `WA_AUTOSTART=1`.

Coverage is in `hub/test/cli/daemon.test.ts` (pure argv checks, live executables, paths with spaces via symlinks, non-wa Node processes ending in `daemon run`, stale and recycled pids) and `hub/test/cli/cli.test.ts` (filesystem snapshot around an isolated unknown command).

### Native TUI transcript identity and footer hints

`hub/src/tui/main.ts` types `transcriptLines` as `TranscriptRow[]` and derives `TranscriptScrollApi` from `ScrollArea.Root`'s render callback instead of redeclaring a narrower interface. The handle keeps all nine `tui` methods and gains no extra `wrapped` slot, so assigning the controller's `scroll` interceptor no longer copies the object at the native type boundary. Whether the wrapper is installed is tracked in controller-local state. The compiled PTY trace now moves the cursor and marker row on Up and Down while keeping the viewport offset matched to the Node oracle.

`hub/src/tui/view.ts` types footer hints as `[ActionId, string]` pairs and takes the full `Keymap`. The pane hint uses the real `next_pane` action instead of a display-only `"tab"` lookup, which removes the partial-binding diagnostic enabler and its warnings and makes remapped pane keys render in the footer.

Coverage is in `hub/test/tui/transcript-api.test.ts` (exact nine-key API shape without `wrapped`, `next_pane` footer remapping, plain Up/Down cursor parity) alongside the compiled PTY check in `scripts/release-diagnostics/native-tui.mjs`.

### Canonical key construction

`sendPolicyFromEnv` in `hub/src/daemon/main.ts` returns one literal with conditional spreads in `SendPolicy` order (`minIntervalS`, `jitterS`, `maxPerMinute`, `quietHours`, `allowlistFile`). Omitted variables leave their keys absent so `SendGuard` keeps `DEFAULT_SEND_POLICY` values.

`projectMessage` in `hub/src/profile.ts` returns one literal in `AgentMessage` order (`id`, `text`, `time`, `sender`, `media`) with conditional spreads.

`DraftStore.put` in `hub/src/drafts.ts` builds drafts in `Draft` order (`id`, `chat`, `agent`, `text`, `replyTo`, `note`, `state`, `revision`, `createdAt`, `updatedAt`, `history`). Once `uqr` is linked into the full CLI graph, scriptc shares its dynamic class helper with `DraftStore` and lowers `DraftStore.put` into the dynamic tier. In that tier, a conditional spread such as `...(replyTo !== undefined ? { replyTo } : {})` lowers to a runtime `fieldAbsent` copy and still triggers SC6014. Constructing the draft with one explicit literal per `replyTo`/`note` presence combination keeps every literal's key set static, so the native binary emits the same key order as Node with no SC6014 warning.

Coverage is in `hub/test/core.test.ts` and `hub/test/daemon/daemon.test.ts` (`Object.keys` and JSON round trips, reversed `note`/`replyTo` input, inherited optional fields on pending-draft updates, empty and partial policy environments).

### Truthful capabilities

`schedule` is removed from `NetworkCapabilities` in `hub/src/ports.ts` and from `WaSidecar.status()` in `hub/src/adapters/wa-sidecar.ts`. The sidecar protocol has no scheduling method. `docs/SIDECAR.md`, `hub/test/adapters/wa-sidecar.test.ts`, and `hub/test/daemon/helpers.ts` now map `send_allowed` only to `send` and `reply`, with `markRead` always available.

## Verification

- Isolated hub suite (Node 24.22.3): 206/206 pass, 0 fail, 0 skipped.
- Isolated sidecar suite (`go test -count=1 ./...`): 3/3 pass, 0 fail; `go vet ./...` clean.
- `scripts/build.sh`: host `darwin-arm64` build succeeds.
- `node scripts/release-diagnostics.mjs`: all 8 steps pass. `scriptc-warnings.json` has zero SC6001, zero SC6014, and one SC6101 (`emitJson` in `hub/src/cli/output.ts`).
- `key-order.json`: policy, draft, and projection key arrays match between Node and native (`policyKeyOrderMatches: true`, `draftKeyOrderDiffers: false`, `projectionKeyOrderDiffers: false`).
- `tui-native.json`: all six comparisons match the Node oracle, including `up-1`, `up-2`, and `down-1` moving the cursor with `viewportDelta: 0`; `nativeViewportOnlyScrollConfirmed: false`; `remainingDescendants: []`.
- `capability-contract.json`: `falseScheduleCapabilityConfirmed: false`; declared and emitted capabilities are `send`, `reply`, and `markRead`.
- `pid-validation.json`: unrelated sleep and non-wa Node `daemon run` are rejected; compiled wa and Node development wa are accepted; all cleanup arrays are empty.
- `unknown-command.json`: exit 1 before `ensureHub`; before and after file trees are identical; `remainingProcesses: []`.
- `node scripts/scriptc-gate.mjs`: 11040/11040 static statements (baseline 10926/10926), 647 dynamic-tier statements (unchanged), `uqr  static` (unchanged).
- `scripts/native-smoke.sh` against `dist/wa`: pass.
- Default state paths: existence-only check confirms all six default paths remain absent (`.release-evidence/default-paths-after-final.json`).

## Remaining limits

Host evidence covers macOS arm64. CI covers Node tests, Go sidecar tests, Ubuntu native smoke, and scriptc static coverage. No real WhatsApp session, pairing, or default state path is accessed. SC6101 in `hub/src/cli/output.ts` remains as an allowed performance warning.
