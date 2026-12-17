import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ROOT, tempDir, removeTree, writeJson } from "./common.mjs"

function lines(path) {
  return readFileSync(path, "utf8").split("\n")
}

function matchingLines(path, pattern) {
  return lines(path).flatMap((text, index) => pattern.test(text) ? [{ line: index + 1, text: text.trim() }] : [])
}

export async function capabilityContract() {
  const serverPath = join(ROOT, "sidecar", "internal", "sidecar", "server.go")
  const portsPath = join(ROOT, "hub", "src", "ports.ts")
  const adapterPath = join(ROOT, "hub", "src", "adapters", "wa-sidecar.ts")
  const architecturePath = join(ROOT, "docs", "ARCHITECTURE.md")
  const sidecarDocPath = join(ROOT, "docs", "SIDECAR.md")
  const testPath = join(ROOT, "hub", "test", "adapters", "wa-sidecar.test.ts")
  const server = readFileSync(serverPath, "utf8")
  const call = /func \(s \*Server\) call\([\s\S]*?\n}\n\nfunc intParam/.exec(server)?.[0] ?? ""
  const protocolMethods = new Set()
  for (const match of call.matchAll(/case\s+([^:\n]+):/g)) {
    for (const value of match[1].matchAll(/"([^"]+)"/g)) protocolMethods.add(value[1])
  }
  const ports = readFileSync(portsPath, "utf8")
  const capabilityBlock = /export interface NetworkCapabilities \{([\s\S]*?)\}/.exec(ports)?.[1] ?? ""
  const declared = [...capabilityBlock.matchAll(/^\s*(\w+)\??:\s*boolean/gm)].map((match) => match[1])

  const work = tempDir("wa-capability-contract-")
  let adapterStatus
  let readOnlyStatus
  try {
    const [{ FakeSidecar }, { WaSidecar }] = await Promise.all([
      import(join(ROOT, "hub", "test", "adapters", "fake-sidecar.ts")),
      import(adapterPath),
    ])
    const fake = new FakeSidecar(work)
    let sendAllowed = true
    fake.on("status", () => ({ connected: true, send_allowed: sendAllowed }))
    await fake.start()
    const adapter = new WaSidecar({ path: fake.path, timeoutMs: 500 })
    try {
      adapterStatus = await adapter.status()
      sendAllowed = false
      readOnlyStatus = await adapter.status()
    } finally {
      await adapter.close()
      await fake.stop()
    }
  } finally {
    removeTree(work)
  }

  const architecture = matchingLines(architecturePath, /Scheduled sends|schedule/)
  const sidecarDoc = matchingLines(sidecarDocPath, /schedule|send_allowed/)
  const tests = matchingLines(testPath, /schedule/)
  const adapterLines = matchingLines(adapterPath, /send: allowed|reply: allowed|schedule: allowed|markRead: true/)
  const matrix = declared.map((capability) => {
    const protocolMethod = capability === "markRead" ? "mark_read" : capability
    return {
      capability,
      declaredInNetworkCapabilities: true,
      protocolMethod,
      protocolSupported: protocolMethods.has(protocolMethod),
      adapterValueWhenSendAllowed: adapterStatus.capabilities[capability],
    }
  })
  const schedule = matrix.find((row) => row.capability === "schedule")
  const path = writeJson("capability-contract.json", {
    protocolMethods: [...protocolMethods].sort(),
    networkCapabilities: declared,
    adapterStatus,
    readOnlyStatus,
    matrix,
    docs: { architecture, sidecar: sidecarDoc },
    adapterLines,
    testExpectations: tests,
    falseScheduleCapabilityConfirmed: schedule?.protocolSupported === false && schedule.adapterValueWhenSendAllowed === true && architecture.length > 0 && tests.some((row) => /schedule: true/.test(row.text)),
  })
  const unsupported = matrix.filter((row) => !row.protocolSupported)
  const readOnlyCaps = readOnlyStatus.capabilities
  const gateMatchesSendAllowed = adapterStatus.capabilities.send === true
    && adapterStatus.capabilities.reply === true
    && adapterStatus.capabilities.markRead === true
    && readOnlyCaps.send === false
    && readOnlyCaps.reply === false
    && readOnlyCaps.markRead === true
  if (unsupported.length > 0 || !gateMatchesSendAllowed || "schedule" in adapterStatus.capabilities || "schedule" in readOnlyCaps) {
    throw new Error(`capability contract mismatch: unsupported=${JSON.stringify(unsupported)}; see ${path}`)
  }
  return path
}
