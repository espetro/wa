# wa

WhatsApp from the terminal: a Node hub with a three-pane TUI built on vercel-labs/tui, a CLI and an MCP server for agents, one hub daemon in the middle. The native single binary is produced with scriptc.

## Read first

- `README.md`: what the product is, its commands, and its safety rules.
- `docs/ARCHITECTURE.md`, `docs/PROTOCOL.md`, `docs/SIDECAR.md`: the hub, the protocol and the sidecar boundary.
- `docs/INSTALL.md` and `docs/RELEASE.md`: the platform matrix, installers, and release gate.
- `docs/I18N.md` and `docs/PREVIEW.md`: locale rules and the fixture-only preview rig.

## The artifact is the product

The shipped artifact is the native binary at `dist/wa`, built by `pnpm -C hub build:native` (the pipeline lives in `hub/vite.config.ts`). The source-run Node CLI (`node hub/src/cli/main.ts`) is for development only.

Anything that has to hold in the release has to be checked in the compiled binary. scriptc compiles TypeScript to native code with value semantics at type boundaries, so behavior that works under Node can differ in the binary. A source-run test never counts as proof for the release.

The native build, the release scripts and the sidecar live on `main`. A release is cut from `main`, and the release workflow refuses a tag that does not resolve there before it builds anything.

## Development commands

- Hub tests: `cd hub && pnpm test` (runs `node --test "test/**/*.test.ts"`; Node 24 rejects a bare `test/` directory argument)
- Compiler coverage: `cd hub && scriptc coverage src/cli/main.ts`
- Fixture preview: `cd hub && pnpm preview` (fixture-only, never touches a live session)
- i18n check: `cd hub && pnpm i18n:check`

Heavy suites and builds run through `coordinate run` (or `flock /tmp/tsc.lock` where coordinate is unavailable), one at a time. `scripts/release-diagnostics.mjs` acquires `flock /tmp/tsc.lock` itself for its build step, so run it directly without an outer `flock`.

## Release gate

Every one of these has to pass, and the gate has to run in CI or from a command nobody wrote in the same pass. A checklist in a prompt is a plan, not a gate.

- The isolated hub suite and the isolated sidecar suite, zero failures.
- `pnpm -C hub build:native` on the host.
- `node scripts/release-diagnostics.mjs` end to end: build, warnings, copy semantics, key order, capabilities, pid validation, unknown command, compiled TUI.
- Zero SC6001 and SC6014 product warnings. SC6101 is a performance warning and not a blocker.
- The key-order probes match between Node and native.
- The compiled TUI PTY trace matches the Node oracle, including Up and Down moving the message cursor and not only scrolling the viewport.
- Capabilities are truthful: no capability the sidecar protocol cannot serve.
- `wa daemon stop` refuses every pid that is not this wa binary or the node development entrypoint.
- An unknown command is rejected before any state exists on disk.
- `go test ./...` and `go vet ./...` in `sidecar/`.
- `scripts/native-smoke.sh` on the host binary.
- Every release tarball stores `wa` with mode `0755` (`scripts/verify-release-tarball.sh`), the runnable ones are extracted and run on their platform runner, and `scripts/mise-install-check.sh` proves the mise install path yields an executable binary.
- The default state paths do not exist after the run: `~/.local/state/wa`, `~/Library/Application Support/wa`, `~/Library/Application Support/whatsapp-tui`, `/tmp/wa-<uid>`.
- CI green on the pushed branch.

## Never

- Never touch real WhatsApp state. Never read or write the default state paths, never pair, never connect, never use a live session. Every test or diagnostic run isolates `HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `WA_HUB_ADDR`, `WA_SIDECAR_ADDR` and `WA_SESSION_DB`. The transport is loopback TCP and the peer is found in a published endpoint file, so those two address variables are what isolate the endpoints. `WA_SOCKET` and `WA_SIDECAR_SOCKET` are still read as legacy aliases for the same two files, but a new isolation sets `WA_HUB_ADDR` and `WA_SIDECAR_ADDR`.
- Any `wa` process that talks to the daemon, the sidecar or the session database runs under an isolated `HOME` (and isolated `XDG_STATE_HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`), never the owner's live HOME. The state directory is `$XDG_STATE_HOME/wa` (default `~/.local/state/wa`), the per-machine cache is `$XDG_CACHE_HOME/wa` (default `~/.cache/wa`, `~/Library/Caches/wa` on macOS), and on macOS the session database is `~/Library/Application Support/wa/session.db`. A run with the real HOME writes into the owner's live state and opens the owner's session database. Set all five to a fresh temporary directory and run the binary from there, the way the release gate does in `scripts/release-diagnostics.mjs` and `scripts/native-smoke.sh`.
- Never merge to main, tag, create a GitHub release, install system wide, delete the whatsapp-tui repository, or mutate a pull request without the owner's approval on the exact payload.
- Never signal a process you did not start.
- Never report success on a checklist you wrote yourself.

## Working rules

- Worktrees live in `$HOME/.worktrees/wa/{ticket}/{keywords}`.
- Keep the main checkout at `/Users/josocjoq/Documents/prjcts/_own/wa` fast-forwarded with `origin/main`, so the project state is visible in one place.
- A workflow step without a `shell:` key runs under the runner's default shell, which is PowerShell on `windows-latest`, so a step whose body is bash fails there instead of running. Give the step `shell: bash` or write it in PowerShell. The release workflow only runs on a tag, so no pull request ever exercises it: every step of it has to be checked by something that runs before the tag, and `scripts/check-workflow-shells.mjs` is that something.
- Use a library's own types for a library's objects. `tui` exports `Part` and `RootFunction`, so the ScrollArea api type can be derived from the library instead of mirrored by hand. A hand-written mirror of a foreign object is copied at the type boundary in the native build, so a patched method stops taking effect in the binary while it still works under Node. This is what broke the arrow keys once: `hub/src/tui/main.ts` narrowed the ScrollArea api to its own `TranscriptScrollApi` interface and the native build lost the patch.
- Never re-declare a third-party API's shape in your own interface, and never add a field to a foreign object to hold your own state. Keep that state in the controller.
- A client that acts as an account (the CLI, the MCP server, the TUI) resolves that account the way every other path resolves it — the `--profile` flag, then `WA_PROFILE`, then the selected account, then the human one — and never falls back to the human credential when it cannot present the account's own: an MCP session that resolves to an agent account is refused the account and token tools by the account it acts as, not only by the credential it holds.
- `docs/USER-FLOWS.md` is written by hand around the edges, but the flow tables and per-entity kind tables in it are generated from `hub/src/flows/registry.ts` by `hub/scripts/flows-doc.ts`. Regeneration splices into the document at the `## Flow index` marker and the per-entity `## <Entity> kinds` markers; it never overwrites the prose above or between them.
- Commit the lock shards under `hub/.intl-ai/locks/` when you add or change strings; `hub/.intl-ai/cache.json` and `check-cache.json` stay ignored.
- A file that a component creates on every start is not evidence of user state. The sidecar creates the session store when it starts, so its presence says nothing about a device: the evidence for a linked device is the live fact (`paired`) and the record of a link that happened once (`onboard.json`). Decide the state in one place (`hub/src/linkstate.ts`) and let the doctor, the health hint, the status reply and the pair flow read that one decision, so no two surfaces can name a different command or claim a logout that never happened.
