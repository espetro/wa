import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { BINARY, FIXTURES, FLOCK, OUT, ROOT, SCRIPTC, execute, tempDir, removeTree, writeJson, writeText } from "./common.mjs"

export function parseScriptcWarnings(raw) {
  const warnings = []
  const pattern = /^(.+):(\d+):(\d+) - warning (SC\d+): ([^\n]+)\n([\s\S]*?)(?=\n(?:\S.*:\d+:\d+ - warning SC\d+:|\d+ warnings?:|warning SC\d+:)|(?![\s\S]))/gm
  for (const match of raw.matchAll(pattern)) {
    const [, file, line, column, code, message, body] = match
    const hint = /(?:^|\n)\s*hint: ([^\n]+)/.exec(body)?.[1] ?? null
    const conversion = /^converting this '([\s\S]*?)' to '([\s\S]*?)' copies it/.exec(message)
    const nativeKeyOrder = /keys as '([^']+)'/.exec(message)?.[1]?.split(", ") ?? null
    warnings.push({
      code,
      file,
      line: Number(line),
      column: Number(column),
      message,
      sourceType: conversion?.[1] ?? null,
      targetType: conversion?.[2] ?? null,
      nativeKeyOrder,
      hint,
      raw: match[0],
    })
  }
  const genericPattern = /^warning (SC\d+): ([^\n]+)\n([\s\S]*?)(?=\n(?:\S.*:\d+:\d+ - warning SC\d+:|warning SC\d+:)|(?![\s\S]))/gm
  for (const match of raw.matchAll(genericPattern)) {
    const [, code, message, body] = match
    warnings.push({
      code,
      file: null,
      line: null,
      column: null,
      message,
      sourceType: null,
      targetType: null,
      nativeKeyOrder: null,
      hint: /(?:^|\n)\s*hint: ([^\n]+)/.exec(body)?.[1] ?? null,
      raw: match[0],
    })
  }
  return warnings
}

export async function buildHost() {
  const result = await execute(FLOCK, ["/tmp/tsc.lock", join(ROOT, "scripts", "build.sh"), "-o", BINARY], {
    timeoutMs: 120000,
    allowFailure: true,
    env: { ...process.env, SCRIPTC, SCRIPTC_VERSION: "0.5.2", WA_VERSION: "0.1.0-observability" },
  })
  writeText("build.raw.log", result.combined)
  const artifact = {
    command: "scripts/build.sh -o dist/wa-observability",
    compiler: SCRIPTC,
    compilerVersion: (await execute(SCRIPTC, ["--version"])).stdout.trim(),
    exitCode: result.code,
    signal: result.signal,
    binary: BINARY,
    binaryExists: existsSync(BINARY),
    rawLog: join(OUT, "build.raw.log"),
  }
  writeJson("build.json", artifact)
  if (result.code !== 0 || !artifact.binaryExists) throw new Error(`host build failed; see ${artifact.rawLog}`)
  return artifact
}

export async function captureWarnings() {
  if (!existsSync(join(OUT, "build.raw.log"))) await buildHost()
  const raw = readFileSync(join(OUT, "build.raw.log"), "utf8")
  const warnings = parseScriptcWarnings(raw)
  const counts = {}
  for (const warning of warnings) counts[warning.code] = (counts[warning.code] ?? 0) + 1
  return writeJson("scriptc-warnings.json", {
    compiler: SCRIPTC,
    rawLog: join(OUT, "build.raw.log"),
    counts,
    warnings,
  })
}

export async function copySemantics() {
  const work = tempDir("wa-copy-semantics-")
  try {
    const source = join(FIXTURES, "copy-semantics.ts")
    const native = join(work, "copy-semantics")
    const nodeResult = await execute(process.execPath, [source])
    const compiled = await execute(FLOCK, ["/tmp/tsc.lock", SCRIPTC, "build", source, "-o", native, "--no-keep-llvm"], {
      timeoutMs: 120000,
      allowFailure: true,
    })
    writeText("copy-semantics-build.raw.log", compiled.combined)
    if (compiled.code !== 0) throw new Error(`copy probe compilation failed: ${compiled.combined}`)
    const nativeResult = await execute(native, [])
    const node = JSON.parse(nodeResult.stdout)
    const nativeValue = JSON.parse(nativeResult.stdout)
    return writeJson("copy-semantics.json", {
      source,
      compiler: SCRIPTC,
      buildLog: join(OUT, "copy-semantics-build.raw.log"),
      buildWarnings: parseScriptcWarnings(compiled.combined),
      node,
      native: nativeValue,
      copyMechanismConfirmed: node.identical === true && node.wideScroll === "application" && nativeValue.identical === false && nativeValue.wideScroll === "viewport" && nativeValue.narrowedScroll === "viewport",
    })
  } finally {
    removeTree(work)
  }
}
