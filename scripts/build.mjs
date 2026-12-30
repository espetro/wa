#!/usr/bin/env node
// Build wa as a single native binary:
//   1. Cross-compile the Go whatsmeow sidecar for the target (CGO_ENABLED=0).
//   2. Gzip + base64 it into hub/src/sidecar/payload.ts via scripts/embed-sidecar.mjs.
//   3. Compile hub/src/cli/main.ts with scriptc.
//
// Usage:
//   node scripts/build.mjs [--target <scriptc-target>] [--goos <os>] [--goarch <arch>] [--static] [-o <out>]
//
// Examples:
//   node scripts/build.mjs                                   # host binary -> dist/wa
//   node scripts/build.mjs --goos linux --goarch amd64 -o dist/wa-linux-x64
//   node scripts/build.mjs --target arm64-apple-macosx14.0.0 --goos darwin --goarch arm64 -o dist/wa-darwin-arm64
//
// The version is baked into both artifacts: the Go sidecar through -ldflags
// and the TypeScript hub through scriptc's --define. WA_VERSION wins; in CI
// the VERSION file is used verbatim because the baked-version job asserts
// the binary reports exactly that; a local build gets -dev-<yyyymmdd>-<n>,
// where n counts the dev builds in dist/, so `wa version` tells a local
// binary apart from a release.

import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const SCRIPTC = process.env.SCRIPTC ?? "scriptc"
const SCRIPTC_VERSION = process.env.SCRIPTC_VERSION ?? "0.6.0"

const args = process.argv.slice(2)
let OUT = "dist/wa"
let TARGET = ""
let STATIC = false
let GOOS = goEnv("GOHOSTOS")
let GOARCH = goEnv("GOHOSTARCH")

function goEnv(name) {
  try {
    return execFileSync("go", ["env", name], { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}

for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  const next = () => {
    if (i + 1 >= args.length) {
      console.error(`missing value for ${arg}`)
      process.exit(2)
    }
    return args[++i]
  }
  if (arg === "--target") TARGET = next()
  else if (arg === "--goos") GOOS = next()
  else if (arg === "--goarch") GOARCH = next()
  else if (arg === "--static") STATIC = true
  else if (arg === "-o" || arg === "--out") OUT = next()
  else {
    console.error(`unknown flag: ${arg}`)
    process.exit(2)
  }
}

if (GOARCH === "x86_64") GOARCH = "amd64"
else if (GOARCH === "aarch64") GOARCH = "arm64"

if (!TARGET) {
  TARGET = {
    "darwin-arm64": "arm64-apple-macosx14.0.0",
    "darwin-amd64": "x86_64-apple-macosx14.0.0",
    "linux-amd64": "x86_64-unknown-linux-gnu",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    // The Windows runtime pack is built for the MSVC triple, and scriptc
    // picks the pack by the triple it is asked for. A gnu triple has no
    // pack, so the whole npm tree is islanded and the build fails with
    // SC1090 at the import sites.
    "windows-amd64": "x86_64-pc-windows-msvc",
  }[`${GOOS}-${GOARCH}`] ?? ""
}

// A local build is not a release: outside CI it gets a -dev-<yyyymmdd>-<n>
// suffix, n counting the dev builds under dist/, so `wa version` tells it
// apart from a binary cut from a tag. CI builds keep the VERSION file
// verbatim because the baked-version job asserts the binary reports exactly
// that; the release workflow always sets WA_VERSION from the tag.
const VERSION_FILE = join(ROOT, "VERSION")
const declared = existsSync(VERSION_FILE) ? readFileSync(VERSION_FILE, "utf8").trim() : ""
let VERSION = process.env.WA_VERSION ?? declared ?? ""
if (!VERSION) VERSION = "0.1.0-dev"
else if (!process.env.WA_VERSION && !process.env.GITHUB_ACTIONS && declared) {
  const seqFile = join(ROOT, "dist", ".wa-dev-seq")
  let seq = 0
  if (existsSync(seqFile)) seq = Number.parseInt(readFileSync(seqFile, "utf8").trim(), 10) || 0
  seq += 1
  mkdirSync(dirname(seqFile), { recursive: true })
  writeFileSync(seqFile, `${seq}\n`)
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "")
  VERSION = `${declared}-dev-${stamp}-${seq}`
}

const WORK = mkdtempSync(join(tmpdir(), "wa-build-"))
try {
  console.log(`==> building Go sidecar (${GOOS}/${GOARCH})`)
  const sidecarBin = join(WORK, GOOS === "windows" ? "wa-sidecar.exe" : "wa-sidecar")
  execFileSync(
    "go",
    [
      "-C", "sidecar", "build", "-trimpath",
      `-ldflags=-s -w -X github.com/espetro/wa/sidecar/internal/sidecar.Version=${VERSION}`,
      "-o", sidecarBin, "./cmd/wa-sidecar",
    ],
    {
      cwd: ROOT,
      env: { ...process.env, CGO_ENABLED: "0", GOOS, GOARCH },
      stdio: "inherit",
    },
  )

  console.log("==> embedding sidecar payload")
  execFileSync(process.execPath, [join(ROOT, "scripts", "embed-sidecar.mjs"), sidecarBin, join(ROOT, "hub", "src", "sidecar", "payload.ts")], { stdio: "inherit" })

  mkdirSync(dirname(join(ROOT, OUT)), { recursive: true })
  console.log(`==> compiling wa with scriptc ${SCRIPTC_VERSION} (target: ${TARGET || "host"})`)
  const scriptcArgs = ["build", "hub/src/cli/main.ts", "-o", OUT, "--no-keep-llvm", `--define=process.env.WA_VERSION=\"${VERSION}\"`]
  if (STATIC) scriptcArgs.push("--static")
  execFileSync(SCRIPTC, scriptcArgs, {
    cwd: ROOT,
    stdio: "inherit",
    env: TARGET ? { ...process.env, SCRIPTC_TARGET: TARGET } : process.env,
  })
  chmodSync(join(ROOT, OUT), 0o755)
  console.log(`==> built ${OUT}`)
} finally {
  rmSync(WORK, { recursive: true, force: true })
}
