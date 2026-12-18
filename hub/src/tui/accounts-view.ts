// What the TUI says about the accounts: the lines of the accounts dialog.
//
// The names, the states and the token ids are data and pass through untouched.
// The chrome around them (what a role is called, what the keys do) is a
// catalog key, so the dialog reads the same in every language.

import type { AccountRow } from "../cli/account.ts"
import type { HealthTone } from "./health-view.ts"
import type { I18n } from "./i18n/index.ts"

export interface AccountLine {
  text: string
  tone: HealthTone
}

/** The state of an account, in the words of the catalog. */
export function accountStateLabel(state: string, i18n: I18n): string {
  const t = i18n.t
  switch (state) {
    case "unpaired":
      return t("accounts.state.unpaired")
    case "pairing":
      return t("accounts.state.pairing")
    case "linked":
      return t("accounts.state.linked")
    case "warming-up":
      return t("accounts.state.warmingUp")
    case "logged-out":
      return t("accounts.state.loggedOut")
    default:
      return t("accounts.state.unknown")
  }
}

/** One line per account: who it is, what it may do, where the device is. */
export function accountLines(
  accounts: AccountRow[],
  selected: number,
  i18n: I18n,
): AccountLine[] {
  const t = i18n.t
  const out: AccountLine[] = []
  accounts.forEach((account, index) => {
    const marker = account.current ? t("accounts.current") : ""
    const role = account.role === "human" ? t("accounts.human") : t("accounts.agent")
    const token = account.hasToken ? t("accounts.token") : t("accounts.noToken")
    const parts = [account.name, role, accountStateLabel(account.state, i18n), token]
    if (marker !== "") parts.push(marker)
    out.push({ text: parts.join("  "), tone: index === selected ? "heading" : "plain" })
  })
  if (accounts.length === 0) out.push({ text: t("accounts.none"), tone: "muted" })
  out.push({ text: "", tone: "plain" })
  out.push({ text: t("accounts.switchHint"), tone: "muted" })
  return out
}
