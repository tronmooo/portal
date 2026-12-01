// Known limits and open questions the integrity run does not fail on.
//
// Each was observed (a scenario step, a property test or a production probe)
// and is either a deliberate design choice or a small discrepancy that was not
// changed without the owner's say. They are printed in docs/INTEGRITY_REPORT.md
// so a known limit is never mistaken for an unknown one. Remove an entry when
// it is fixed or decided; add one rather than loosening a check.
export interface Known {
  kind: "discrepancy" | "sync" | "gap" | "question";
  title: string;
  detail: string;
  /** Where it was seen. */
  evidence: string;
}

export const KNOWN: Known[] = [
  {
    kind: "gap",
    title: "There is no onboarding screen; the onboarding wizard was removed on purpose",
    detail: "OnboardingWizard was taken off the app on 2026-03-25 (\"Fix production bugs: remove onboarding wizard…\") and its file left unused, as was the quick-create button (removed 2026-05-06). POST /api/onboarding/complete still exists and is verified at the API (api-rest.onboarding-complete); no screen calls it. Whether to bring an onboarding flow back is a product decision. The coverage map no longer counts files the app does not load as screens.",
    evidence: "git history (f7d902c5, 03e446cc); scripts/workflow-inventory.ts reachableClientFiles",
  },
  {
    kind: "gap",
    title: "ENVIRONMENT — the smoke account's mailbox does not accept mail, so a password-reset email cannot be sent to it on production",
    detail: "Supabase answers email_address_invalid for the smoke account's address (the provider marked it as bouncing). The reset link itself was verified end to end on the auth-release preview against the production auth service with a deliverable address, and on the isolated stack through its mail catcher (accounts.password-change-and-reset). A production gate that needs a delivered email needs a deliverable test mailbox.",
    evidence: "production auth logs, 2026-11-27 (auth release verification); tests/password-reset-link-session.test.ts",
  },
  {
    kind: "gap",
    title: "Chat: two purchases of the same name in one message are two expenses only when the message counts them with a price each",
    detail: "The tool gate's \"one request creates ONE record\" rule (findDuplicateCreateInTurn) refuses a second create of the same name for the same owner within one chat turn; it stops the model filing one thing twice, including its own double call of create_expense. For an expense it lets through as many same-name records as the message states in the form \"<count> <things> … $<price> each\" for that thing at that price (expenseRepeatAllowance, shared/expense-each.ts), and a single call for such a message is split into one per purchase. Any other wording of two identical purchases in ONE message (\"a coffee, and another coffee, $5\") still comes out as one expense; said in separate messages they are two, as ruled (I14).",
    evidence: "shared/ai-tool-routing.ts findDuplicateCreateInTurn; shared/expense-each.ts; tests/chat-each-purchase-two-expenses.test.ts",
  },
  {
    kind: "question",
    title: "OPEN — chat: a budget for a category outside the fixed list is filed somewhere different each time",
    detail: "\"Set a budget of $90 for gifts\" was saved under Shopping; \"raise my gifts budget to $120\" then made a General budget of $120; \"delete my gifts budget\" deleted General. The budget tools tell the model the category MUST be one of the screens' categories (EXPENSE_CATEGORIES — since 2026-11-28 the same list the Budget popup offers, so \"travel\" is kept as travel; it used to be filed as transport), so for anything OFF that list it picks one, and not the same one twice — and a delete then acts on the guess, which could remove a real General budget. The API itself keeps an unknown name as its own budget. Not changed: whether an unlisted category should be refused, asked about, mapped by a fixed table or allowed as its own budget is a product decision.",
    evidence: "chat.money-records, preview a4f09e3, 2026-11-27 (replies recorded in test-results); server/ai-engine.ts set_budget / delete_budget",
  },
  {
    kind: "sync",
    title: "Another device learns of a write on its next navigation, its return to the tab, or within 30 seconds — not instantly",
    detail: "There is no push channel. Every read carries the account's version map and the app asks for it on each in-app navigation, on return to the tab and twice a minute (lib/server-versions.ts); a domain another device moved is then read again. A screen that is simply left open can therefore show the old value for up to ~30 s.",
    evidence: "browser.written-elsewhere (measures both); client/src/App.tsx VersionWatch",
  },
  {
    kind: "sync",
    title: "Another device's reads can be up to about two seconds behind a write",
    detail: "The server's response cache is keyed by a data version each instance memoizes for ~2 s. The device that made the write carries the new version in its next requests and always reads fresh (0 stale of 384 reads, production, 2026-11-27). A different device, which has no such token, can be answered from the pre-write cache for up to ~2 s (17 of 64 dashboard-bootstrap reads immediately after a write).",
    evidence: "production probe, 2026-11-27 (server/routes.ts VERSION_MEMO_MS)",
  },
  {
    kind: "gap",
    title: "The preview and production share one database",
    detail: "A branch preview reads and writes the same Supabase project as production, so a live run against a preview still writes as the smoke account in the production database (under the same gate lock). There is no separate test database; isolation is by account, enforced by row-level security (verified by hardening.account-isolation).",
    evidence: "tests/smoke/fixture/account.ts; hardening.account-isolation",
  },
];
