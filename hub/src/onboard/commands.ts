// CLI glue for `wa pair` and `wa doctor`: flag parsing, progress rendering,
// exit codes. Keeps main.ts a thin dispatcher.

import { runPair, sidecarSyncProbe, type PairEvent, type PairMode } from "./pair.ts"
import { doctorExitCode, probeLinkFact, runDoctor, writeBundle, type DoctorCheck } from "./doctor.ts"
import { stateDir as defaultStateDir } from "../cli/paths.ts"
import { probe } from "../cli/daemon.ts"
import { repairSidecar } from "../cli/sidecar.ts"
import { jsonMode } from "../cli/output.ts"
import { qrPlainLines, qrTerminalLines } from "../cli/qr.ts"

export interface CommandFlags {
  json: boolean
  profile?: string
  code?: boolean
  qr?: boolean
  phone?: string
  force?: boolean
  bundle?: string
  repair?: boolean
}

const PHONE_RE = /^\+[1-9]\d{6,14}$/

export function renderPairEvent(ev: PairEvent): void {
  if (ev.stage === "qr" && ev.data) {
    const lines = process.stderr.isTTY ? qrTerminalLines(ev.data) : qrPlainLines(ev.data)
    process.stderr.write("pair: scan the QR code on your phone (WhatsApp → Linked devices → Link a device)\n")
    process.stderr.write(lines.join("\n") + "\n")
    return
  }
  const line = (() => {
    switch (ev.stage) {
      case "spawn":
        return null // too noisy for humans; tests see it via emit
      case "link":
        return "pair: connecting to WhatsApp…"
      case "code":
        return `pair: enter code ${ev.code ?? ""} on your phone (WhatsApp → Linked devices → Link with phone number)`
      case "connect":
        return "pair: device linked, waiting for connection…"
      case "history":
        return `pair: syncing history (${ev.chats ?? 0} chats${ev.messages !== undefined ? `, ${ev.messages} messages` : ""})`
      case "done":
        return "pair: done"
      case "error":
        return `pair: ${ev.message ?? "error"}`
      default:
        return null
    }
  })()
  if (!line) return
  process.stderr.write(line + "\n")
}

export async function pairCommand(flags: CommandFlags): Promise<number> {
  if (flags.code && flags.qr) {
    process.stderr.write("wa pair: --code and --qr are mutually exclusive\n")
    return 1
  }
  const mode: PairMode = flags.qr ? "qr" : "code"
  const phone = flags.phone
  if (mode === "code" && phone !== undefined && !PHONE_RE.test(phone)) {
    process.stderr.write(`wa pair: --phone must be E.164 like +15550000001, got ${JSON.stringify(phone)}\n`)
    return 1
  }
  if (mode === "code" && phone === undefined) {
    process.stderr.write("wa pair: --phone +NN... is required for pair-code mode (or use --qr)\n")
    return 1
  }
  const res = await runPair({
    mode,
    phone,
    force: flags.force === true,
    stateDir: defaultStateDir(),
    probe: sidecarSyncProbe(),
    probeTimeoutMs: 30_000,
    emit: renderPairEvent,
    // The live link fact, from the same place the doctor reads it: the hub's
    // status reply, with the sidecar's own answer as the fallback. The
    // refusal needs it, so a device that is linked right now is never
    // replaced without `--force`.
    linkProbe: () => probeLinkFact({}),
    // A sidecar that was already running opened the session store before
    // the pairing wrote the device into it: it holds no linked device in
    // memory and never connects. Restart it on the new store so the link
    // goes live and the history probe below reads the sidecar that can
    // actually sync.
    afterLink: async () => {
      const repair = await repairSidecar()
      process.stderr.write(
        repair.ok
          ? `wa pair: ${repair.message}\n`
          : `wa pair: warning: the sidecar did not come back (${repair.message}); run \`wa doctor\`\n`,
      )
    },
  })
  if (res.ok) {
    process.stderr.write(`wa pair: ${res.message}${res.backupPath ? ` (session backup: ${res.backupPath})` : ""}\n`)
    if (res.replacedPath) {
      // The store file that was there before is safe: it was backed up and
      // moved aside. Say so, so the owner knows nothing was thrown away.
      process.stderr.write(
        `wa pair: the previous session store was backed up${res.replacedBackupPath ? ` to ${res.replacedBackupPath}` : ""} and moved aside to ${res.replacedPath}\n`,
      )
    }
    // The owner has to know what to do next, and the product has to be in a
    // state where `wa doctor` passes. Say exactly which command that is.
    const hubUp = await probe()
    process.stderr.write(
      hubUp
        ? "wa pair: next: run `wa tui` (the hub is already running; `wa doctor` checks the stack)\n"
        : "wa pair: next: run `wa daemon start`, then `wa tui` (`wa doctor` checks the stack)\n",
    )
    return 0
  }
  process.stderr.write(`wa pair: ${res.message}\n`)
  return 1
}

function renderChecks(checks: DoctorCheck[]): void {
  const width = Math.max(...checks.map((c) => c.name.length), 4)
  for (const c of checks) {
    const label = c.status.toUpperCase().padEnd(4)
    process.stdout.write(`${label}  ${c.name.padEnd(width)}  ${c.detail}\n`)
  }
}

export async function doctorCommand(flags: CommandFlags): Promise<number> {
  if (flags.repair) {
    // The repair is the same one the doctor points at: it brings a broken
    // sidecar back without touching the WhatsApp identity.
    const repair = await repairSidecar()
    process.stderr.write(
      repair.ok ? `wa doctor: ${repair.message}\n` : `wa doctor: repair failed: ${repair.message}\n`,
    )
    if (!repair.ok) return 1
  }
  const report = await runDoctor({ profile: flags.profile })
  if (flags.bundle) {
    const dir = writeBundle(flags.bundle, report, report.facts.state_dir)
    process.stderr.write(`wa doctor: bundle written to ${dir}\n`)
  }
  if (jsonMode({ json: flags.json, tty: Boolean(process.stdout.isTTY) })) {
    // Single JSON object; keeps the legacy flat keys other tools parse.
    process.stdout.write(JSON.stringify({ ...report.facts, checks: report.checks, warmup: report.warmup, generatedAt: report.generatedAt, version: report.version }) + "\n")
  } else {
    renderChecks(report.checks)
    const fails = report.checks.filter((c) => c.status === "fail").length
    const warns = report.checks.filter((c) => c.status === "warn").length
    process.stdout.write(`\n${fails} fail, ${warns} warn, ${report.checks.length - fails - warns} pass\n`)
  }
  return doctorExitCode(report)
}
