# Draft issue for vercel-labs/scriptc — owner approval required before posting

**Title:** Windows: npm-static auto-detection islands packages that compile statically on POSIX — `resolveBareModule` js-only pass answers no runtime JS entry on the Windows host

**Body:**

On Windows, scriptc 0.6.0 islands npm packages (`@chttp/mcp`, `@cutils/cli`, `uqr`) that the same tree compiles statically on macOS and Linux. The build then fails with SC1090 at the consumer's import sites, because the island's bindings have no lowering.

## Symptom

`scriptc build hub/src/cli/main.ts --target x86_64-pc-windows-msvc` on `windows-latest`:

```
hub/src/cli/mcp.ts:668:18 - error SC1090: constructing values other than classes declared in the program is not supported yet
  const server = new Server({ ... })
hub/src/cli/mcp.ts:824:11 - error SC1090: the reference to 'parseBody' (a binding form with no lowering) is not supported yet
hub/src/cli/mcp.ts:829:29 - error SC1090: the reference to 'errorFor' ...
hub/src/cli/mcp.ts:833:8  - error SC1090: the reference to 'isNotification' ...
hub/src/cli/mcp.ts:839:11 - error SC1090: the reference to 'requestId' ...
```

The same command from `macos-15` or `linux-x64-gnu` compiles all three packages statically and links.

## Why the packages are islanded

`detectAutoPackages` (frontend/pipeline.ts) calls `npmStaticIneligibleReason` (frontend/npm-static.ts), which resolves the package's runtime JS entry with `resolveBareModule(fromFile, pkg, "js-only")`. On the Windows host this returns `null` for these packages, so the reason is `"no runtime JS entry resolves"` and the package is left as a Node island. On POSIX the same call returns the `dist/esm/index.js` entry and the package compiles.

The packages ship identical bytes on every host (no platform-specific code, no `os`/`process.platform` branches, plain ESM under `dist/esm/`). The difference is purely in how the js-only resolution answers on Windows.

## What differs on the Windows host

The candidates, in the order I would check:

1. **pnpm + junctions.** The project installs with pnpm; `node_modules/@chttp/mcp` is a junction to `node_modules/.pnpm/@chttp+mcp@0.6.0_.../node_modules/@chttp/mcp`. `trackedRealpath` uses `realpathSync.native` (input-tracker.ts `systemRealpath`), and `resolveBareModule`'s `inPackage`/`withWorkspace` walk realpaths. If the realpath'd answer on Windows escapes the expected `node_modules` shape, `packageDirOf` / `npmPackageNameOf` can mis-attribute the file and the js-only pass finds no entry.

2. **Checker transport.** On Windows the tsc-ts checker runs over a named pipe (`Ts7NamedPipeIo`, ts7/rpc-process.ts); on POSIX a FIFO (`Ts7FifoIo`). If the checker answers module resolutions differently under the named-pipe transport, the js-only probe sees no runtime file.

3. **Path normalization.** `normalizeResolvedPath` collapses `\` to `/` at the resolver boundary, but `isAbsolute`/`join`/`resolve` from `node:path` run in the host's native separator. A path that is absolute under POSIX (`/d/a/...` from Git bash) is not absolute under Windows (`D:\...`), and `isNodeModulesPath`/`isInstalledPackagePath` gate on `isAbsolute`.

## Reproduction

A minimal program that imports a value from `@chttp/mcp` (or `@cutils/cli`, or `uqr`), built with scriptc 0.6.0 on `windows-latest` with the package installed via pnpm. The package is islanded and the value import fails with SC1090. The same build on `macos-15` compiles the package statically.

## Suggested direction

Instrument `npmStaticIneligibleReason` / `resolveBareModule(mode: "js-only")` on Windows to print why the runtime JS entry does not resolve for a package that resolves on POSIX. The fix is likely a path-handling or realpath attribution correction in the js-only pass for the Windows host, not a new feature.

Happy to run a patched compiler on the CI matrix or open a PR with a failing corpus program if that helps narrow it.
