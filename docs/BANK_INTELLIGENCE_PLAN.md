# Bank Intelligence — plan (2026-12-06)

Owner, 2026-12-06: "If I was gonna give you connection to my bank account …
what would you want to see … come up with a plan and push it … building on
the infrastructure."

**Thesis.** Portol already *predicts* money: a bill's elapsed date is assumed
paid (A7), a pay day with nothing confirmed is assumed received (IS5/IS6),
an Auto Pay payment is `verification: "assumed"` (A2). A bank feed turns each
prediction into **confirmed**, **different**, or **didn't happen**, and gives a
truthful starting balance for a forward-looking number. Everything below is
built on modules that exist; nothing adds a second calculation (Rule 1), and
everything a screen shows is derived on read from the records (Rule 5).

What exists today (do not rebuild):

| Piece | Module |
| --- | --- |
| Bank rows in, normalized, signed, deduped | `shared/bank-sync.ts`, `server/bank-sync.ts` (BS1–BS8) |
| Settled rows into the Portol ledger | `planLedgerRows` → statement-import engine (`import-uid:`) |
| Bank charge confirms an assumed bill date | `matchBillCharge`, `settleBillFromBank` |
| Bank charge confirms an assumed Auto Pay payment | `matchAssumedPayment`, `reconcileBankTransaction` (A5) |
| Bank deposit confirms a pay day | `matchIncomeDeposit` (IS8) |
| Transfers between own accounts | `financial_transfer_links` |
| Cash flow over a period | `cashFlowForPeriod` / `cashFlowBetween` (IS5) |
| Pay days with one status | `incomeLedgerForMonth` (IS6) |
| Next bill dates | `rollBillsForward`, `buildBillsTimeline` (A7) |
| Net worth over time | `shared/net-worth-history.ts` (NW1–NW4) |
| Asset cost of ownership | `computeAssetFinancials`, `computeAssetPosition` (IS11, AR-2) |

---

## Phase 1 — Verified books ("how much of this is real?")

**What the person sees.** On Finance, under the period's In / Out: *"92 % of
this month confirmed by your bank"*. Tapping it lists what is still only
assumed, each with why: "Electric — assumed paid Dec 3, no matching charge
yet", "Paycheck Dec 1 — assumed, no deposit found". A bill date whose window
(`BILL_MATCH_DAYS` past due) has closed with no charge on a synced account is
raised in Needs Attention as **"No bank charge found"** — a question, never an
automatic "missed" (A3 stays a person's act).

**Build.**
- `shared/verified-books.ts` — `verificationOf(period, inputs, bankCoverage)`:
  walks the SAME rows `cashFlowBetween` counts and labels each `confirmed`
  (a bank row, a confirmed stamp, a person's entry) / `assumed` / `unverifiable`
  (account not synced). Returns shares by amount and the open list. Pure.
- `bankCoverage`: which accounts were synced through which day
  (`getBankSyncState` already knows the window); an assumption on a day after
  the last sync is `pending`, not "no charge".
- Alert: `isBankUnconfirmedRule` beside the date-rule engine, id through
  `dateAlertId` (Rule 8, one dismissal store).
- Server: `financeSnapshot.verification` computed beside `cashFlow`
  (`DERIVED_ENDPOINT_DEPENDENCIES`: expenses, incomes, profiles, bank).
- *Guards:* `tests/verified-books.test.ts` (a matrix: Auto Pay assumed → bank
  row → confirmed; no row past window → open; unsynced account → unverifiable;
  shares sum to the cash-flow figure to the cent — an AGREEMENT test with
  `cashFlowBetween`), `tests/verified-books.dom.test.tsx`.

## Phase 2 — Safe to spend (one forward number)

**What the person sees.** One figure on Finance, the Executive Money card and
chat home: *"Safe to spend until Fri Dec 12: $640"*, opening its picture
(owner rule "every figure opens its picture"): the balance, minus each bill
due before the next pay day, minus the usual daily spending for those days.

**Build.**
- `shared/safe-to-spend.ts` — `safeToSpend({ today, accounts, bills, incomeLedger, expenses })`:
  - start = spendable balance of accounts the person marked as spending
    accounts (default: depository accounts linked to a Portol account, BS6),
    via `accountAvailableBalance` / `resolveAccountBalance`;
  - horizon = next `expected` pay day from `incomeLedgerForMonth` (none →
    14 days, said so);
  - minus bills due inside the horizon from `buildBillsTimeline` (a variable
    bill at `variableBillProjection`, L9) and loan instalments from
    `debtPaymentRows`;
  - minus typical discretionary spend/day: median of the last 90 days of
    `cashFlowBetween` OUT that is not a bill or loan payment;
  - answers `{ amount, horizon, parts[], status }` where status is
    `ok | stale-balance | no-accounts | error` — a stale or missing balance is
    a status, never a zero (Rule 7).
- Read in ONE place per screen through `useSafeToSpend`; server serves it in
  the finance snapshot so chat (`get_summary`) reads the same figure.
- *Guards:* `tests/safe-to-spend.test.ts` (parts sum to the figure; a bill
  paid early leaves the horizon; Auto Pay assumed payment already debited is
  not subtracted twice), agreement test across Finance / Executive / chat.

## Phase 3 — Recurring charges Portol doesn't know about

**What the person sees.** "Found 3 recurring charges not on your bills" —
Hulu $17.99 monthly since Sep, Planet Fitness $24.99, iCloud $2.99 — each with
**Add as bill** (pre-filled, Auto Pay on, `autoRecordSince` = next date) or
**Not a bill** (stored as the merchant's exclusion). Also: **price changes**
on a bill Portol knows ("Spotify $10.99 → $11.99 since Nov"), and a **trial
that converted** (first charge after a $0 / $1 charge).

**Build.**
- `shared/recurring-detect.ts` — `detectRecurring(bankRows, bills)`: group
  settled outflows by normalized merchant (reuse the description cleaning the
  import engine uses); a series is 3+ charges at a steady cadence (weekly /
  monthly / yearly ± tolerance) with amounts within `BILL_MATCH_TOLERANCE`;
  drop series already covered by a bill (`matchBillCharge` over its dates).
  Pure, derived on read; offers are never stored, only the person's "Not a
  bill" answer (preference `bank_recurring_dismissed`, under a lock).
- Add as bill goes through the existing `create_obligation` path (L1: a card
  payment found this way is offered as the card's payment, never a second
  bill).
- *Guards:* `tests/recurring-detect.test.ts`, the offer card's dom test.

## Phase 4 — Real cost of owning things

**What the person sees.** The asset's Financials tab: "Gas $184, insurance
$96, repairs $0 this month — from your bank", and the cost of ownership,
monthly cash flow and lifecycle repair-vs-replace all running on real charges.

**Build.**
- Matching is a suggestion the person confirms once per merchant: "Shell —
  file under Honda CR-V?" → a rule `merchant → asset` (preference
  `bank_merchant_links`). Later charges carry the asset link through the
  ledger import (the expense's existing asset link), so `computeAssetFinancials`
  and LC3 (deepest asset wins) need no change.
- *Guard:* a ledger row from a linked merchant appears in the asset's
  `costEntries` once.

## Phase 5 — Net-worth history from the bank

Every sync writes the account's balance for its as-of day into the account's
`balanceHistory` (the store NW2 already reads) through `adjustAccountBalance`,
only for linked accounts (BS6). Past days come from the bank's own balance
when given; never back-filled by arithmetic. NW4's "Insufficient history"
then clears on its own as evidence accrues. *Guard:* extend
`tests/net-worth-history.test.ts` with a bank-fed account.

## Phase 6 — Close the gaps BS lists as not built

- Loan payments from the bank: a charge matched to a loan's instalment goes
  through `planDebtPayment` (L5: principal lowers the balance, interest is the
  expense, A4) instead of being skipped.
- Refunds: a refund matched to an earlier expense (merchant + amount ≤
  original, within 60 days) reduces that expense's period, never counted as
  income.
- Undo a sync also re-opens the bill dates and pay days it confirmed (stamp
  the run id on the confirmation, BS7).
- Credit limit and utilization from the bank (`accountCreditLimit` exists).

## Phase 7 — Money beside the rest of life (later, opt-in)

Patterns across records only Portol holds: spending vs sleep, mood, calendar
("delivery spend is 3× on days after < 6 h sleep"). Built as a Wellness
COMPARE widget source (H7) so it inherits H9 (a pattern, not a diagnosis,
`MIN_COMPARE_DAYS`) and H10 (one subject). Off until switched on.

---

## Order and gates

1. **Real-bank verification first.** Run one sync end to end through the MCP
   door with a real connector (the session has a brokerage/bank connector) on
   the owner's go-ahead, and record what lands — BS is "not verified" today.
2. Phase 1 → 2 → 3 (each shippable alone; 1 and 2 need no migration).
3. Phases 4–6 as the owner asks; 7 last.

Each phase: one module, an entry in `docs/INTEGRITY_REGISTER.md` if it closes
a defect category, its routes/tools in the workflow matrix and
`tests/integrity/model.ts` (I3), and a live check against the smoke account
(never real bank data in tests).

## Not doing

- Moving money, paying bills or sending anything to a bank. Read only.
- Letting a model compute any figure: the model copies rows; arithmetic is
  Portol's (BS2, N1a's principle).
- Storing derived flags ("resolved", "is recurring"): derived on read (Rule 5).
