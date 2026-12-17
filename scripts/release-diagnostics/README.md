# Release diagnostics

Run from the repository root with Node 24 or newer:

```sh
node scripts/release-diagnostics.mjs all
```

Useful individual steps are `build`, `warnings`, `copy`, `capabilities`, `pid`, `unknown`, and `tui`. `all` runs the complete sequence. Set `SCRIPTC` to override the compiler, `WA_RELEASE_BINARY` to use an existing host binary, and `WA_RELEASE_EVIDENCE` to change the output directory.

The runner creates an isolated temporary HOME, XDG state/runtime/config directories, WA socket paths, session database path, and TMPDIR. The TUI and capability checks use fake Unix-socket hubs. Process checks spawn only controlled fixtures or daemons in those isolated environments and clean them up by verified PID.

Artifacts default to `.release-evidence/`, which is gitignored. Raw compiler logs and ANSI output are retained next to stable JSON and NDJSON summaries. No generated binary, sidecar payload, or evidence artifact is intended for commit.
