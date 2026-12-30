// The wa native build, driven by vite: `pnpm -C hub build:native`.
//
// vite has nothing to bundle here — scriptc compiles TypeScript straight to a
// native executable — so this config is the pipeline's conductor. The
// wa-native plugin cross-compiles the Go sidecar and embeds its payload in
// buildStart, then runs `scriptc build` in closeBundle. The vite bundle
// itself is a stub (scripts/native-stub.ts) whose output lands in
// dist/.vite and is discarded; the plugin hooks are the product.
//
// Environment:
//   GOOS, GOARCH    sidecar target (default: the host, via `go env`)
//   WA_TARGET       scriptc target triple (default: derived from GOOS/GOARCH;
//                   unset on a host build lets scriptc pick)
//   WA_STATIC=1     pass scriptc --static (fully static Linux binary)
//   WA_OUT          output path, repo-relative (default: dist/wa)
//   WA_VERSION      baked version; unset locally the build gets
//                   <VERSION>-dev-<yyyymmdd>-<seq>, seq counting the dev
//                   builds in dist/.wa-dev-seq. CI keeps VERSION verbatim
//                   (the baked-version job asserts it); releases set
//                   WA_VERSION from the tag.
//   SCRIPTC         scriptc binary (default: scriptc on PATH)
//   SCRIPTC_VERSION only reported in the log (default: 0.6.0)

import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig, type Plugin } from "vite"

const HUB = resolve(dirname(fileURLToPath(import.meta.url)))
const ROOT = resolve(HUB, "..")
const SCRIPTC = process.env.SCRIPTC ?? "scriptc"
const SCRIPTC_VERSION = process.env.SCRIPTC_VERSION ?? "0.6.0"

function goEnv(name: string): string {
  try {
    return execFileSync("go", ["env", name], { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}

interface NativeConfig {
  goos: string
  goarch: string
  target: string
  static: boolean
  out: string
  version: string
}

/** The build's inputs, read once from the environment. */
function nativeConfig(): NativeConfig {
  let goarch = process.env.GOARCH || goEnv("GOHOSTARCH")
  if (goarch === "x86_64") goarch = "amd64"
  else if (goarch === "aarch64") goarch = "arm64"
  const goos = process.env.GOOS || goEnv("GOHOSTOS")

  let target = process.env.WA_TARGET ?? ""
  if (!target) {
    target = {
      "darwin-arm64": "arm64-apple-macosx14.0.0",
      "darwin-amd64": "x86_64-apple-macosx14.0.0",
      "linux-amd64": "x86_64-unknown-linux-gnu",
      "linux-arm64": "aarch64-unknown-linux-gnu",
      // The Windows runtime pack is built for the MSVC triple, and scriptc
      // picks the pack by the triple it is asked for. A gnu triple has no
      // pack, so the whole npm tree is islanded and the build fails with
      // SC1090 at the import sites.
      "windows-amd64": "x86_64-pc-windows-msvc",
    }[`${goos}-${goarch}`] ?? ""
  }

  // A local build is not a release: outside CI it gets a -dev-<yyyymmdd>-<n>
  // suffix, n counting the dev builds under dist/, so `wa version` tells it
  // apart from a binary cut from a tag. CI builds keep the VERSION file
  // verbatim because the baked-version job asserts the binary reports exactly
  // that; the release workflow always sets WA_VERSION from the tag.
  const versionFile = join(ROOT, "VERSION")
  const declared = existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : ""
  let version = process.env.WA_VERSION ?? declared ?? ""
  if (!version) version = "0.1.0-dev"
  else if (!process.env.WA_VERSION && !process.env.GITHUB_ACTIONS && declared) {
    const seqFile = join(ROOT, "dist", ".wa-dev-seq")
    let seq = 0
    if (existsSync(seqFile)) seq = Number.parseInt(readFileSync(seqFile, "utf8").trim(), 10) || 0
    seq += 1
    mkdirSync(dirname(seqFile), { recursive: true })
    writeFileSync(seqFile, `${seq}\n`)
    const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "")
    version = `${declared}-dev-${stamp}-${seq}`
  }

  return {
    goos,
    goarch,
    target,
    static: process.env.WA_STATIC === "1" || process.env.WA_STATIC === "true",
    out: process.env.WA_OUT ?? "dist/wa",
    version,
  }
}

/**
 * The native pipeline as a vite plugin: the Go sidecar and its payload in
 * buildStart, the scriptc compile in closeBundle. The work dir lives for the
 * build and is removed when it ends, pass or fail.
 */
function waNative(): Plugin {
  let work = ""
  let cfg: NativeConfig | null = null
  return {
    name: "wa-native",
    apply: "build",
    buildStart() {
      cfg = nativeConfig()
      work = mkdtempSync(join(tmpdir(), "wa-build-"))
      const c = cfg
      console.log(`wa-native: building Go sidecar (${c.goos}/${c.goarch})`)
      const sidecarBin = join(work, c.goos === "windows" ? "wa-sidecar.exe" : "wa-sidecar")
      execFileSync(
        "go",
        [
          "-C", "sidecar", "build", "-trimpath",
          `-ldflags=-s -w -X github.com/espetro/wa/sidecar/internal/sidecar.Version=${c.version}`,
          "-o", sidecarBin, "./cmd/wa-sidecar",
        ],
        {
          cwd: ROOT,
          env: { ...process.env, CGO_ENABLED: "0", GOOS: c.goos, GOARCH: c.goarch },
          stdio: "inherit",
        },
      )
      console.log("wa-native: embedding sidecar payload")
      execFileSync(process.execPath, [join(ROOT, "scripts", "embed-sidecar.mjs"), sidecarBin, join(HUB, "src", "sidecar", "payload.ts")], { stdio: "inherit" })
    },
    closeBundle() {
      const c = cfg
      if (c === null) return
      try {
        const outPath = resolve(ROOT, c.out)
        mkdirSync(dirname(outPath), { recursive: true })
        console.log(`wa-native: compiling wa with scriptc ${SCRIPTC_VERSION} (target: ${c.target || "host"})`)
        const scriptcArgs = ["build", "hub/src/cli/main.ts", "-o", outPath, "--no-keep-llvm", `--define=process.env.WA_VERSION=\"${c.version}\"`]
        if (c.static) scriptcArgs.push("--static")
        execFileSync(SCRIPTC, scriptcArgs, {
          cwd: ROOT,
          stdio: "inherit",
          env: c.target ? { ...process.env, SCRIPTC_TARGET: c.target } : process.env,
        })
        chmodSync(outPath, 0o755)
        console.log(`wa-native: built ${outPath} (${c.version})`)
      } finally {
        rmSync(work, { recursive: true, force: true })
        work = ""
      }
    },
  }
}

export default defineConfig({
  // The bundle is a stub: vite only provides the hook pipeline. Its output
  // lands in dist/.vite, which dist/'s ignore rules already cover.
  logLevel: "warn",
  build: {
    outDir: "../dist/.vite",
    emptyOutDir: false,
    minify: false,
    lib: {
      entry: "scripts/native-stub.ts",
      formats: ["es"],
      fileName: () => "stub.js",
    },
  },
  plugins: [waNative()],
})
