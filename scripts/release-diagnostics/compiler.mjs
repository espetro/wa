import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BINARY, COMPILE_TIMEOUT_MS, FIXTURES, FLOCK, OUT, ROOT, SCRIPTC, execute, tempDir, removeTree, writeJson, writeText } from "./common.mjs"

export function parseScriptcWarnings(raw) {
  const warnings = []
  const pattern = /^(.+):(\d+):(\d+) - warning (SC\d+): ([^\n]+)\n([\s\S]*?)(?=\n(?:\S.*:\d+:\d+ - warning SC\d+:|\d+ warnings?:|warning SC\d+:)|(?![\s\S]))/gm
  for (const match of raw.matchAll(pattern)) {
    const [, file, line, column, code, message, body] = match
    const hint = /(?:^|\n)\s*hint: ([^\n]+)/.exec(body)?.[1] ?? null
    const conversion = /^converting this '([\s\S]*?)' to '([\s\S]*?)' copies it/.exec(message)
      ?? /^this conversion copies the '([\s\S]*?)' inside the value into a '([\s\S]*?)' \(/.exec(message)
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
    timeoutMs: COMPILE_TIMEOUT_MS,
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

export async function keyOrder() {
  const work = tempDir("wa-key-order-")
  try {
    const source = join(FIXTURES, "key-order.ts")
    const daemonSource = readFileSync(join(ROOT, "hub", "src", "daemon", "main.ts"), "utf8")
    const extracted = /export function sendPolicyFromEnv[\s\S]*?\n}/.exec(daemonSource)?.[0]
    if (!extracted) throw new Error("could not extract sendPolicyFromEnv")
    const policySourceText = `import type { SendPolicy } from ${JSON.stringify(join(ROOT, "hub", "src", "daemon", "sendguard.ts"))}\n\n${extracted}\n\nconst policy = sendPolicyFromEnv({\n  WA_MAX_PER_MINUTE: "9",\n  WA_MIN_INTERVAL_S: "2",\n  WA_ALLOWLIST_FILE: "allowlist.txt",\n  WA_JITTER_S: "1",\n  WA_QUIET_HOURS: "22-06",\n})\nconsole.log(JSON.stringify({ policy, policyKeys: Object.keys(policy) }))\n`
    writeText("policy-key-order-source.ts", policySourceText)
    const policySource = join(work, "policy-key-order.ts")
    writeFileSync(policySource, policySourceText)
    const compile = async (input, output, log) => {
      const compiled = await execute(FLOCK, ["/tmp/tsc.lock", SCRIPTC, "build", input, "-o", output, "--no-keep-llvm"], { timeoutMs: COMPILE_TIMEOUT_MS, allowFailure: true })
      writeText(log, compiled.combined)
      if (compiled.code !== 0) throw new Error(`${log}: code=${compiled.code} signal=${compiled.signal} timedOut=${compiled.timedOut}\n${compiled.combined}`)
      return compiled
    }
    const [nodeResult, policyNodeResult] = await Promise.all([
      execute(process.execPath, [source]),
      execute(process.execPath, [policySource]),
    ])
    const compiled = await compile(source, join(work, "key-order"), "key-order-build.raw.log")
    const policyCompiled = await compile(policySource, join(work, "policy-key-order"), "policy-key-order-build.raw.log")
    const [nativeResult, policyNativeResult] = await Promise.all([
      execute(join(work, "key-order"), []),
      execute(join(work, "policy-key-order"), []),
    ])
    const node = { ...JSON.parse(nodeResult.stdout), ...JSON.parse(policyNodeResult.stdout) }
    const nativeValue = { ...JSON.parse(nativeResult.stdout), ...JSON.parse(policyNativeResult.stdout) }
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
    return writeJson("key-order.json", {
      sources: {
        draftAndProjection: source,
        sendPolicyExtractedFrom: join(ROOT, "hub", "src", "daemon", "main.ts"),
        sendPolicyEvidence: join(OUT, "policy-key-order-source.ts"),
      },
      compiler: SCRIPTC,
      buildLogs: [join(OUT, "key-order-build.raw.log"), join(OUT, "policy-key-order-build.raw.log")],
      buildWarnings: [...parseScriptcWarnings(compiled.combined), ...parseScriptcWarnings(policyCompiled.combined)],
      node,
      native: nativeValue,
      policyKeyOrderMatches: same(node.policyKeys, nativeValue.policyKeys),
      draftKeyOrderDiffers: !same(node.draftKeys, nativeValue.draftKeys),
      projectionKeyOrderDiffers: !same(node.projectionKeys, nativeValue.projectionKeys),
    })
  } finally {
    removeTree(work)
  }
}

export async function copySemantics() {
  const work = tempDir("wa-copy-semantics-")
  try {
    const source = join(FIXTURES, "copy-semantics.ts")
    const native = join(work, "copy-semantics")
    const nodeResult = await execute(process.execPath, [source])
    const compiled = await execute(FLOCK, ["/tmp/tsc.lock", SCRIPTC, "build", source, "-o", native, "--no-keep-llvm"], {
      timeoutMs: COMPILE_TIMEOUT_MS,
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
