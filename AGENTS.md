# wa

wa is a WhatsApp terminal client: a Node hub with a Go whatsmeow sidecar, a three pane TUI built on vercel-labs/tui, and a native single binary produced with scriptc.

## The artifact is the product

The shipped artifact is the native binary at `dist/wa`, built by `scripts/build.sh`. The source-run Node CLI (`node hub/src/cli/main.ts`) is for development only.

Anything that has to hold in the release has to be checked in the compiled binary. scriptc compiles TypeScript to native code with value semantics at type boundaries, so behaviour that works under Node can differ in the binary. A source-run test never counts as proof for the release.

## Release gate

Every one of these has to pass, and the gate has to run in CI or from a command nobody wrote in the same pass. A checklist in a prompt is a plan, not a gate.

- The isolated hub suite and the isolated sidecar suite, zero failures.
- `scripts/build.sh` on the host.
- `node scripts/release-diagnostics.mjs` end to end, all eight steps: build, warnings, copy semantics, key order, capabilities, pid validation, unknown command, compiled TUI.
- Zero SC6001 and SC6014 product warnings. SC6101 is a performance warning and not a blocker.
- The three key-order probes match between Node and native.
- The compiled TUI PTY trace matches the Node oracle, including Up and Down moving the message cursor and not only scrolling the viewport.
- Capabilities are truthful: no capability the sidecar protocol cannot serve.
- `wa daemon stop` refuses every pid that is not this wa binary or the node development entrypoint.
- An unknown command is rejected before any state exists on disk.
- `go test ./...` and `go vet ./...` in `sidecar/`.
- `scripts/native-smoke.sh` on the host binary.
- The default state paths do not exist: `~/.local/state/wa`, `~/Library/Application Support/wa`, `~/Library/Application Support/whatsapp-tui`, `/tmp/wa-<uid>`.
- CI green on the pushed branch.

## Never

- Never touch real WhatsApp state. Never read or write the default state paths, never pair, never connect, never use a live session. Every run isolates `HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `WA_SOCKET`, `WA_SIDECAR_SOCKET` and `WA_SESSION_DB`.
- Never merge to main, tag, create a GitHub release, install system wide, delete the whatsapp-tui repository, or mutate a pull request without the owner's approval on the exact payload.
- Never signal a process you did not start.
- Never report success on a checklist you wrote yourself.

## Working rules

- Heavy suites and builds run under `flock /tmp/tsc.lock`, one at a time.
- Worktrees live in `$HOME/.worktrees/wa/{ticket}/{keywords}`.
- Keep the main checkout at `/Users/josocjoq/Documents/prjcts/_own/wa` fast-forwarded with `origin/main`, so the project state is visible in one place.
- Use a library's own types for a library's objects. `tui` exports `Part` and `RootFunction`, so the ScrollArea api type can be derived from the library instead of mirrored by hand. A hand-written mirror of a foreign object is copied at the type boundary in the native build, so a patched method stops taking effect in the binary while it still works under Node. This is what broke the arrow keys once: `hub/src/tui/main.ts` narrowed the ScrollArea api to its own `TranscriptScrollApi` interface and then patched `scroll` on it.
- Never re-declare a third-party API's shape in your own interface, and never add a field to a foreign object to hold your own state. Keep that state in the controller.
