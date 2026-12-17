# Release diagnostics

Run from the repository root with Node 24 or newer, Go, scriptc 0.5.2, and Python 3 on macOS:

```sh
node scripts/release-diagnostics.mjs
node scripts/release-diagnostics.mjs --step tui
node scripts/release-diagnostics.mjs --step warnings,copy,capabilities
```

The default step is `all`. Individual steps are `build`, `warnings`, `copy`, `key-order`, `capabilities`, `pid`, `unknown`, and `tui`. Set `SCRIPTC` to override the compiler, `FLOCK` to override the compile lock command, `WA_RELEASE_COMPILE_TIMEOUT_MS` to change the lock-plus-compile timeout (default 600000), `WA_RELEASE_BINARY` to use an existing host binary, and `WA_RELEASE_EVIDENCE` to change the output directory.

The runner creates an isolated temporary HOME, XDG state/runtime/config directories, WA socket paths, session database path, and TMPDIR. Short `/tmp/wa-rd-*` roots keep macOS Unix socket paths below the platform limit. The TUI and capability checks use fake Unix-socket hubs. Process checks spawn only controlled fixtures or daemons in those isolated environments and clean them up by verified PID and exact command line.

The TUI step uses `pty-driver.py` to allocate a real pseudo-terminal, interprets synchronized ANSI frames, and aligns the visible transcript against the synthetic fixture's known rows. A native-only Tab focuses the transcript after Enter. Vim `k` and `j` are controls for the application cursor path before Up and Down probe the ScrollArea interception path. A development-optimization binary can be selected with `WA_RELEASE_BINARY` when a native stack trace is needed.

The `hintParts` parameter in `hub/src/tui/view.ts` intentionally accepts partial bindings. This type-only diagnostic enabler reflects the existing display-key fallback: the footer probes `tab`, which is not an `ActionId`. Node already returned `undefined`; native compilation otherwise threw before the first frame.

Artifacts default to `.release-evidence/`, which is gitignored:

- `build.raw.log`, `build.json`, and `scriptc-warnings.json`: full compiler output and parsed warnings.
- `copy-semantics-build.raw.log` and `copy-semantics.json`: independent Node/native object identity and mutation comparison.
- `key-order-build.raw.log`, `policy-key-order-build.raw.log`, `policy-key-order-source.ts`, and `key-order.json`: runtime key-order comparison for the exact extracted send-policy function, draft updates, and message projection.
- `capability-contract.json`: protocol, interface, adapter, documentation, and test contract matrix.
- `pid-validation.json`: exact spawned and observed command lines, acceptance decisions, child processes, and cleanup.
- `unknown-command.json`: before/after filesystem and process state, rejection output, and cleanup.
- `tui-node-oracle.json`, `tui-native.ndjson`, `tui-native.raw.ansi`, and `tui-native.json`: expected and compiled interactive behavior.
- `summary.json`: selected steps, results, durations, and isolation paths.

No generated binary, sidecar payload, or evidence artifact is intended for commit.
