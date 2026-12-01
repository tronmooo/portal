# Integrity register

The register of Portol's single implementations. For every business
calculation, classification, ownership rule, permission, filter and
relationship it names the ONE implementation the product must call, the guard
that holds it there, every place that still re-implements it, and the incident
that made it a rule.

- **The guard** is one table-driven test, `tests/single-implementation-register.test.ts`.
  Each row below is a row of it (`row:` id). It scans `client/src`, `server`
  and `shared` for the source shapes that re-implement a concept outside its
  canonical module.
- **The baseline** is `tests/fixtures/single-implementation-baseline.json`:
  every known violation, by file and matched text. The test is a RATCHET: a
  violation not in the baseline fails CI (even when another one was fixed in
  the same change), and a baselined violation that is gone fails CI until the
  baseline is lowered in the same change. To lower it:
  `SINGLE_IMPL_WRITE=1 npx vitest run tests/single-implementation-register.test.ts`
  (it refuses when any row would grow), then mark the item fixed here.
- **The rule for reviewers**: a finding of a RECURRING category of defect
  becomes a row here and in the guard, not only a regression test.
- **The maps** this register sits beside: `docs/INTEGRITY_MAP.md` (per data
  type: where it is stored, every door that changes it, the figures it feeds)
  and `docs/WORKFLOW_MATRIX.md` (every route, chat tool and screen, and the
  tests that name them). The dependency map below adds, per derived figure,
  who READS it.

Line numbers are as of `origin/main` 0b15b7f1 (2026-12-01); the baseline
holds the matched text, so it does not drift with line numbers. Status is
**open** unless stated. "Disagree" marks a copy that can make two screens show
different figures for the same data today.

Source: the read-only single-implementation audit of 2026-12-01.

## Contents

| Concept | Canonical (what the product calls) | Rows | Open |
|---|---|---|---|
| [Net worth / balance sheet](#net-worth) | `server/net-worth-history.ts#balanceSheetLines` → `financeSnapshot`; client `net-worth-view.ts#netWorthView` | `net-worth` (28) | 28 |
| [Asset value / liability fields](#asset-value) | `shared/asset-value.ts#resolveAssetValue`, `shared/liability-fields.ts#readBalance` / `readMonthlyPayment` | `asset-value` (29), `asset-value-server-copies` (4), `asset-value-currentvalue-chain` (0), `liability-field-chains` (0) | 33 |
| [Test-data classification](#test-data) | being replaced (structural test-data PR) | — | — |
| [Profile scope / ownership](#profile-scope) | `shared/profile-filter.ts#passesProfileFilter`, `shared/ownership-model.ts#itemVisibleForSelection` | `profile-scope` (64) | 64 |
| [Bill next date](#bill-next-date) | `shared/bills-timeline.ts#nextBillDate` / `rollBillsForward` | `bill-next-date` (13) | 13 |
| [Task done / overdue](#task-done) | `shared/task-occurrences.ts#isTaskOccurrenceDone`, `shared/task-counts.ts#countTasksByDay` | `task-done` (37) | 37 |
| [Local day / today](#local-day) | `shared/timezone.ts#getUserToday`, `shared/date-rules.ts#daysBetweenISO` | `local-today` (12), `day-difference` (21) | 33 |
| [Counts](#counts) | `shared/task-counts.ts#countTasksByDay` | `counts` (11) | 11 |
| [Period spend / income / budget / cash flow](#period-totals) | `financeSnapshot` over `shared/expense-ledger.ts#monthlySpend` | `period-spend` (19) | 19 |
| [Monthly normalisation](#monthly-normalisation) | `shared/obligation-windows.ts#toMonthlyAmount` | `monthly-normalisation` (10) | 10 |
| [Cache keys of derived payloads](#cache-keys) | `client/src/lib/cache-bus.ts#domainKeys` / `DERIVED_*`, `shared/query-keys.ts#scopedKey` | `cache-key-reachable` (61), `cache-key-template` (20), `cache-key-seed-shape` (3) | 84 |
| [AI chat / MCP / AI modes / spreadsheet](#ai-and-sheets) | the screens' own producers (above) | `ai-money-totals` (17) | 17 |
| [Goal progress](#goal-progress) | none yet (to be `shared/goal-progress.ts#goalProgressPct`) | `goal-progress` (11) | 11 |
| [Tracker latest value](#tracker-latest) | none yet (beside `shared/tracker-summary.ts`) | `tracker-latest` (17) | 17 |
| [Type-set classification](#type-sets) | `shared/asset-value.ts#isAssetTabProfile` / `isNetWorthLiabilityProfile`, `shared/scope.ts#PERSON_TYPES`, `isRecurringBillProfile` | `type-sets` (88), `person-types` (57), `recurring-bill-test` (3) | 148 |
| [Duplicate detection](#duplicate-detection) | `shared/duplicate-guard.ts#findPossibleDuplicates` + idempotency keys | `duplicate-detection` (3) | 3 |
| [`shared/domain/*` layer](#domain-layer) | wire or delete | `domain-unused-exports` (100) | 100 |

---

<a id="net-worth"></a>
## 1. Net worth / balance sheet

**Canonical.** Server: `server/net-worth-history.ts#balanceSheetLines`, served
as `financeSnapshot.totalAssetValue` / `totalLiabilities` / `assetBreakdown` /
`liabilityBreakdown` (`server/supabase-storage.ts` `getDashboardEnhanced`), and
`financeSnapshot.netWorthChange` / `GET /api/net-worth/history` for change over
time (NW1). Client: `client/src/lib/net-worth-view.ts#netWorthView` is the one
reader of the snapshot (the headline is the sum of the rows shown).
`shared/net-worth.ts#computeNetWorth` is a SECOND, parallel canon used by two
dashboard cards and the AI prompt; it is listed as a violation until it is
folded into the balance sheet or deleted.

**Guard.** `row: net-worth` — `computeNetWorth(` / `calculateNetWorth(` outside
their definitions; a raw read of `snap|fin|enh|data.totalAssetValue|totalLiabilities`
outside `netWorthView`; a `.reduce(` over `resolveAssetValue` /
`resolveLiabilityBalance` (a client "live walk"); a second
`getProfileAssetValue` balance sheet.

**Incidents.** 2026-07-25: "KPI header $1,398,804 / Net Worth pop-up
$1,398,954" (two derivations of the same sheet). I7, 2026-11-27: a `loan`-typed
profile counted as an asset AND a debt in the server snapshot. 2026-11-30:
"▼75% this month" against a stored snapshot row (NW1–NW4).

**Open violations** (Disagree: YES for every one but `takeNetWorthSnapshot`,
which is allowed as the audit log):
- `client/src/components/dashboard/ExecutiveBriefing.tsx`: 1156, 2121, 2123 — open
- `client/src/components/hub/HubKpiStrip.tsx`: 184 — open
- `client/src/lib/sheet-functions.ts`: 85, 86 — open
- `client/src/pages/dashboard.tsx`: 642, 646, 3779, 3783, 3790, 3791, 4063, 4064, 5193, 5238 — open
- `client/src/pages/finance.tsx`: 1348, 1349 — open
- `server/ai-financial-snapshot.ts`: 33 — open
- `server/finance-routes.ts`: 784 — open
- `server/routes.ts`: 3381, 3382, 3383 — open
- `server/storage.ts`: 3310 — open
- `server/supabase-storage.ts`: 10084 — open
- `shared/chat-home.ts`: 318, 319 — open
- `shared/exec-widgets.ts`: 257 — open

Notes from the audit: the dashboard hero walk (`dashboard.tsx` 597–647) has
no `isAssetProfile` and no ownership share; FinanceWidget and the Net Worth
drill-down (3742–3791, 4037–4088) are parent-only, so rows ≠ headline under
co-ownership; `HubKpiStrip`, `ExecutiveBriefing`, `finance.tsx` and
`chat-home` subtract the snapshot totals directly, skipping `netWorthView`;
`server/finance-routes.ts` (connected finance) uses `isLiabilityProfile`, so
recurring bills with a balance count; chat's `get_asset_rollup` /
`get_liability_summary` (`server/ai-engine.ts` 15817, 11716) and AI modes'
assets block (`server/ai-modes.ts` 244) walk profiles on their own (rows
`asset-value`, `type-sets`); the spreadsheet's `=NETWORTH()` reads
`enh.totalAssetValue`, a field the payload does not have at that level, so it
returns 0.

<a id="asset-value"></a>
## 2. Asset value, liability balance and payment fields

**Canonical.** `shared/asset-value.ts#resolveAssetValue` /
`resolveLiabilityBalance` (pass the PROFILE, not its fields — I7);
`shared/liability-fields.ts#readBalance` / `readMonthlyPayment` /
`readOriginalBalance` / `readInterestRatePct` (L2, L3);
`shared/valuation/context.ts#currentAssetValue` for "what is it worth now".

**Guard.** `row: asset-value` — any `??` / `||` chain of two or more value keys
(`currentValue`, `value`, `cost`, `amount`, `balance`, `currentBalance`,
`remainingBalance`, `loanBalance`, `monthlyPayment`, `monthlyAmount`,
`monthlyCost`, `originalBalance`, `creditLimit`, …) on a fields object
(`f`, `fin`, `finance`, `other`, `housing`, `fields`, `x.fields`), including
chains written one operand per line; a resolver handed bare `fields`.
`row: asset-value-server-copies` — the second server resolvers
(`resolveMonthlyPayment`, `extractBaseLoans`, `extractMonthlyExpense`) and
importing a resolver from `server/supabase-storage`.
`row: asset-value-currentvalue-chain` (folded in from `sync-rules-guards` §1,
baseline 0) and `row: liability-field-chains` (folded in from
`no-inline-liability-field-chains`, baseline 0) keep the two older guards.

**Incidents.** 2026-10-09: one screen showed a different value because of an
inline chain (Rule 1). 2026-11-18: the chat said "refinanced" and the record
kept 6.25% / $311,172 (an alias write discarded, L2); "APR 90.00%" from a
guessed rate unit (L3); fourteen spellings of "interest rate" in five chains.

**Open violations** (Disagree: YES except the presence tests in
`profile-detail`, which are excluded):
- `client/src/components/asset/AssetOverviewLayout.tsx`: 189 — open
- `client/src/components/asset/CurrentValueCard.tsx`: 112 — open
- `client/src/pages/finance.tsx`: 1593 — open
- `client/src/pages/profile-detail.tsx`: 555, 3746, 5083, 10062, 10219, 10375, 10534, 12708 — open
- `client/src/pages/trackers.tsx`: 6483, 6484, 6922, 6929, 7123, 7128, 7189, 7193 — open
- `server/ai-engine.ts`: 15834 — open
- `server/ai-envelope.ts`: 531, 532 — open
- `server/asset-lifecycle-service.ts`: 111 — open
- `server/routes.ts`: 6566 — open
- `shared/calendar-adapters.ts`: 471 — open
- `shared/domain/liability-payment.ts`: 116 — open
- `shared/liability-schedule.ts`: 193 — open
- `shared/profile-summary-fingerprint.ts`: 14, 15 — open

Server copies:
- `server/routes.ts`: 236 — open
- `server/supabase-storage.ts`: 411 — open
- `shared/asset-rollup.ts`: 85, 102 — open

<a id="test-data"></a>
## 3. Test / demo data classification

**Status: being replaced (structural test-data PR).** Another change is
deleting every name-pattern classification (`shared/test-data.ts`,
`shared/domain/data-environment.ts`, `client/src/lib/showTestData.ts`,
`netWorthView`'s hiding, the `includeTestData` parameters and the storage read
filters) and adds its own guard. No row here; `shared/domain/data-environment.ts`
is also left out of `row: domain-unused-exports`.

The audit's divergence, for the record: `isTestEntity` checks `name` and
`description` but tasks carry `title`, so `stats.activeTasks` counts test tasks
that `HubKpiStrip` and the AI briefing drop; the snapshot never drops
test-named profiles while `netWorthView` hides them on some net-worth surfaces
only; chat tools, AI modes, spreadsheet functions and insights hide nothing.

<a id="profile-scope"></a>
## 4. Profile scope and ownership

**Canonical.** Records: `shared/profile-filter.ts#passesProfileFilter`
(with `effectiveSelection` / `selfInSelection`). Holdings (assets, debts):
`shared/ownership-model.ts#itemVisibleForSelection` over `buildOwnerIndex`.
Money by share: `server/net-worth-history.ts#scopeShare`. Owner candidates:
`shared/scope.ts#ownerCandidatesForProfile` / `withAncestorOwnerIds`. Writes:
`server/ownership-writer.ts` (Rule 9). `shared/domain/ownership.ts` is
**unused — to be deleted or wired** (only `resolveRequestedScope` is called,
from chat).

**Guard.** `row: profile-scope` — `.linkedProfiles.includes(` / `.some(` and
`filterIds|fpIds.includes(` outside the canonical modules. Write paths that
must read the raw list (merging profiles, linking a document, which links an
update adds, the event form's checkboxes, the chip's label) are allowed by
line, each with its reason in the test.

**Incidents.** 2026-11-09: "Nothing on your list" while a leftover selection
hid the user's own two tasks (Rule 4). Rule 9: deleting a profile left records
pointing at a missing owner.

**Open violations** (Disagree: YES — parent-only scope ignores co-owners and
grandparents; a bare `includes` misses the orphan → Self rule;
`server/storage.ts` (MemStorage) diverges from Supabase storage and the tests
run on it):
- `client/src/pages/dashboard.tsx`: 3747, 3751, 3764, 3765, 4044, 4045, 4135 — open
- `client/src/pages/profile-detail.tsx`: 4169, 4170, 4218, 8982, 8986, 9025 — open
- `client/src/pages/trackers.tsx`: 5708, 7540 — open
- `server/ai-engine.ts`: 1794, 3308, 8079, 8156, 8164, 8180, 8186, 8195, 9373, 9934, 9956, 10313, 10413, 15166, 15789, 15790, 16101, 16145, 16340, 16452, 17087, 17096, 17105, 17114, 17123 — open
- `server/content-service.ts`: 79 — open
- `server/journal-reflection.ts`: 87 — open
- `server/liability-payments.ts`: 805 — open
- `server/routes.ts`: 5154, 11564 — open
- `server/storage.ts`: 1109, 1110, 1111, 1112, 1117, 1119, 1253, 1264, 1275, 1297, 1308, 2065, 2072, 2095 — open
- `server/supabase-storage.ts`: 5763, 8165, 8451, 8569 — open
- `shared/exec-widgets.ts`: 246 — open

<a id="bill-next-date"></a>
## 5a. A bill's next due date

**Canonical.** `shared/bills-timeline.ts#nextBillDate` / `rollBillsForward` /
`upcomingBillDate` / `nextBillDateForFields` / `shownOccurrenceToPay` (A7: an
elapsed recurring due date is assumed paid; it is a READ rule). A loan's next
payment: `shared/loan-facts.ts#nextLoanDueDate` via
`getRecordTemporalStatus` (L4). `shared/obligation-windows.ts#isUpcomingBill`
is dead and contradicted by `tests/one-bill-reads-the-same-everywhere.test.ts`.

**Guard.** `row: bill-next-date` — a bill's stored `.nextDueDate` read on a
client screen in an expression that does not go through the canonical
functions (appointment / refill dates on Wellness, and previews of a payload
about to be created, are allowed).

**Incident.** 2026-11-21/22 (owner): "115d overdue" on a subscription, and
five months of a subscription in one month's Expenses (A7).

**Open violations** (Disagree: YES — a subscription reads "overdue" or shows
an old "Next:" date):
- `client/src/components/CalendarManagerPanel.tsx`: 930 — open
- `client/src/components/DrillDownDialog.tsx`: 218, 219 — open
- `client/src/components/SmartFillDialog.tsx`: 482 — open
- `client/src/components/dashboard/BriefingPopups.tsx`: 352, 417, 455, 600 — open
- `client/src/pages/dashboard.tsx`: 4024 — open
- `client/src/pages/profile-detail.tsx`: 5404, 5744, 5745, 9263 — open

<a id="task-done"></a>
## 5b. Task done / open / overdue

**Canonical.** `shared/task-occurrences.ts#isTaskOccurrenceDone` (a repeating
task's occurrence; an undated task is done when its row is) and
`shared/task-counts.ts#countTasksByDay` (open / overdue / due today /
upcoming / unscheduled). `shared/domain/counts.ts` and
`shared/domain/date-status.ts` are **unused — to be deleted or wired**.

**Guard.** `row: task-done` — a `filter|some|every|find` predicate testing
`status === / !== "done"` outside the canonical modules (a series occurrence's
own `o.status` is excluded).

**Incidents.** 2026-11-24: "no tasks, overdue items or events" beside
"7 tasks due, 1 late" (Rule 1, `briefingFacts`); QA 2026-11-24: the Calendar
and the task disagreed on done (Rule 6).

**Open violations** (Disagree: YES — status-only means a repeating task is
never "done"; each has its own overdue math):
- `client/src/components/dashboard/ExecutiveBriefing.tsx`: 1182, 1183 — open
- `client/src/components/modes/ModeParts.tsx`: 201 — open
- `client/src/pages/tasks.tsx`: 958, 959 — open
- `server/ai-engine.ts`: 8165, 9397, 9489, 14777, 14779, 14781, 15357, 15359, 15808, 16471, 16489, 18595, 18602 — open
- `server/ai-modes.ts`: 213, 216 — open
- `server/insights-engine.ts`: 217, 231 — open
- `server/liability-payments.ts`: 782 — open
- `server/routes.ts`: 11201, 11265, 11266, 11600 — open
- `server/storage.ts`: 1604, 2606 — open
- `server/supabase-storage.ts`: 540, 8238, 8606 — open
- `server/weekly-review.ts`: 237 — open
- `server/workspace-intel.ts`: 79 — open
- `shared/calendar-adapters.ts`: 641 — open
- `shared/exec-widgets.ts`: 238, 325 — open

<a id="local-day"></a>
## 5c. Local-day parsing and "today"

**Canonical.** Server and shared: `shared/timezone.ts#getUserToday` /
`toLocalDateStr` / `localDayOf` / `parseLocalDate`. Client:
`client/src/lib/format.ts#parseLocalDate`, `client/src/lib/dates.ts`. Day
arithmetic: `shared/date-rules.ts#daysBetweenISO` / `daysUntilISO`.
`shared/upcoming-dates.ts#todayISO` uses the host's zone and is to be folded in.

**Guard.** `row: local-today` — `new Date().toISOString().slice|split(` (UTC
"today", wrong every evening west of Greenwich). `row: day-difference` — a
private `daysBetween` / `dayDiff` / `daysDiff` / `daysFromToday` /
`diffDays` helper outside `date-rules` and `client/src/lib/dates.ts`.

**Incident.** L6, 2026-11-18: `new Date("2026-11-18")` made Activity say
Nov 17.

**Open violations — UTC today** (Disagree: YES in the evening):
- `client/src/lib/warmup.ts`: 32 — open
- `client/src/pages/finance.tsx`: 419, 2589, 2647 — open
- `server/ai-modes.ts`: 193 — open
- `server/finance-import.ts`: 308, 504 — open
- `server/finance-routes.ts`: 772 — open
- `server/valuation/providers/market-research.ts`: 99 — open
- `server/workspace-ai.ts`: 181 — open
- `server/workspace-intel.ts`: 33 — open
- `shared/calendar-adapters.ts`: 883 — open

**Open violations — private day-difference helpers** (low each; one canon would do):
- `client/src/components/dashboard/ExecutiveBriefing.tsx`: 1184 — open
- `client/src/pages/profile-detail.tsx`: 1378 — open
- `server/dashboard-explain.ts`: 13 — open
- `server/insights-engine.ts`: 594 — open
- `server/notification-service.ts`: 243 — open
- `shared/attention.ts`: 171 — open
- `shared/bills-timeline.ts`: 75 — open
- `shared/calendar-adapters.ts`: 382 — open
- `shared/chat-suggestions.ts`: 94 — open
- `shared/debt-payments-timeline.ts`: 38 — open
- `shared/domain/date-status.ts`: 83 — open
- `shared/domain/wellness-window.ts`: 39 — open
- `shared/executive-sections.ts`: 268 — open
- `shared/finance-calc.ts`: 755 — open
- `shared/finance-import-insights.ts`: 48 — open
- `shared/now-rank.ts`: 63 — open
- `shared/obligation-windows.ts`: 419 — open
- `shared/overview-compose.ts`: 124 — open
- `shared/record-details.ts`: 768 — open
- `shared/tracker-analytics.ts`: 225 — open
- `shared/upcoming-dates.ts`: 285 — open

Not covered by a row yet (the audit lists them; patterns were too noisy to
baseline precisely): bare `new Date(dateOnly)` comparisons
(`server/ai-engine.ts` 16100–16491, `routes.ts` 7906/8074,
`weekly-review.ts` 119, `overview-engine.ts` 78, `shared/tracker-insights.ts`
401, `shared/chart-data.ts` 127, `wellness.tsx` 165, `profile-detail.tsx`
1488/1519/1541); `ExpiringWarrantiesCard` (`dashboard.tsx` 4112–4155) and
`getExpirationStatus` (`profile-detail.tsx` 1941–1951) bypassing
`shared/date-rules.ts`; `getStats`' inline streaks (`supabase-storage.ts`
8055–8154) beside `shared/streak.ts` / `habit-progress`.

<a id="counts"></a>
## 6. Counts shown on screens

**Canonical.** `shared/task-counts.ts#countTasksByDay` (used by
`HubKpiStrip`, `shared/dashboard-briefing.ts`, `shared/chat-home.ts`). Bills:
`upcomingBillDate` on both server paths (already one). `shared/domain/counts.ts`
is **unused — to be deleted or wired** (its tests call `getTaskCount` twice and
conclude that "surfaces agree").

**Guard.** `row: counts` — a client read of the server's `activeTasks` /
`overdueTasks` (a status-only count that disagrees with `countTasksByDay`), and
the hand-edited optimistic patches of those keys.

**Incident.** 2026-11-24: the dashboard summary denied a non-zero count
(Rule 1, `reconcileBriefing`).

**Open violations** (Disagree: YES — `stats.activeTasks` counts test tasks and
repeating tasks differently from the tile beside it):
- `client/src/components/dashboard/TaskHabitPopups.tsx`: 213 — open
- `client/src/components/hub/HubKpiStrip.tsx`: 251, 252 — open
- `client/src/pages/dashboard.tsx`: 1085, 1480, 1746, 1783, 1792, 1917, 4848 — open
- `client/src/pages/settings.tsx`: 546 — open

Not covered by a row yet: three document/alert counts (`dashboard.tsx` 457,
1387, 1694; `HubKpiStrip` 283); trackers `stats.totalTrackers` vs
`trackers.length` (`profile-detail.tsx` 6709); habits done today (`getStats`
8106–8118 vs `habitsDayRollup`).

<a id="period-totals"></a>
## 7. Period spend, income, budget and cash flow

**Canonical.** The server `financeSnapshot` (`getDashboardEnhanced`,
`server/supabase-storage.ts`): `totalMonthlySpend` (month to date, nothing
dated after today), `spendByCategory` (`withEffectiveCategories` +
`budgetCategoryKey`), `monthlyIncome` (`sumMonthIncomeToDate`),
`monthlyObligationTotal` (`isActiveObligation` + `toMonthlyAmount`), over
`shared/expense-ledger.ts#monthlySpend` / `rowsInMonth` / `spendByCategory` /
`sumExpenses`. `shared/domain/financial-period.ts` is **unused — to be
deleted or wired** (the server cites it in comments and re-implements it).
Cash flow and the budget summary have NO server field yet: every screen
assembles them (to be served as `cashFlow` / `budgetSummary`).

**Guard.** `row: period-spend` — a month filter on rows
(`.date.startsWith(month)`, `.date.slice(0, 7) === month`) and a second
exported `spendByCategory` / `sumByCategory` / `calculateSpendingByCategory` /
`periodTotals` / `totalSpend` outside the ledger (the snapshot's own lines in
`getDashboardEnhanced` are allowed as the canon).

**Incident.** Finding C of the audit: the bootstrap's `budgetSummary` counts
future-dated rows while `dashboard.tsx` excludes them, and its seed key never
lands (row `cache-key-seed-shape`).

**Open violations** (Disagree: YES — future-dated rows, raw categories, test
rows, a rolling 30 days called "this month"):
- `client/src/components/dashboard/BriefingPopups.tsx`: 408 — open
- `client/src/components/dashboard/HeroKPIPopups.tsx`: 619 — open
- `client/src/pages/dashboard.tsx`: 549, 3436, 3695 — open
- `client/src/pages/finance.tsx`: 1381, 1498 — open
- `server/ai-engine.ts`: 10629, 15778 — open
- `server/routes.ts`: 5079 — open
- `server/supabase-storage.ts`: 531, 8057 — open
- `shared/budget-ledger.ts`: 157 — open
- `shared/domain/financial-period.ts`: 108 — open
- `shared/finance-calc.ts`: 463 — open
- `shared/finance-import-insights.ts`: 156, 157 — open
- `shared/spending-baseline.ts`: 79, 88 — open

Not covered by a row yet: cash flow assembled client-side (`dashboard.tsx`
684, 3728, 3991 — the drill omits unpaid bills that the card subtracts, on the
same screen; `ExecutiveBriefing.tsx` 1170–1179; `CashFlowView.tsx` 61;
`MoneyOverview`; `sheet-functions.ts` 149); chat's `get_cashflow` (also MCP
`portol_get_cashflow`) uses a different model (`cashflow_projections` plus
full loan instalments as expenses, against A4).

<a id="monthly-normalisation"></a>
## 7b. Monthly normalisation

**Canonical.** `shared/obligation-windows.ts#toMonthlyAmount`
(`shared/overview-compose.ts#monthlyEquivalent` delegates to it).

**Guard.** `row: monthly-normalisation` — `52 / 12`, `26 / 12`, `365 / 12`,
`4.33…` outside the canonical module.

**Open violations** (Disagree: YES — `cost * 4.345` vs `52 / 12`; the
dashboard's "Monthly Bills" skips `isActiveObligation`):
- `client/src/pages/dashboard.tsx`: 4011, 4012 — open
- `client/src/pages/profile-detail.tsx`: 560, 5686, 5687, 5688, 11772, 11773, 11774 — open
- `client/src/pages/trackers.tsx`: 7125 — open

<a id="cache-keys"></a>
## 8. Cache keys of derived payloads

**Canonical.** `client/src/lib/cache-bus.ts`: `domainKeys` (each domain's own
lists plus every derived endpoint that reads it), `DERIVED_ENDPOINT_DEPENDENCIES`,
`DERIVED_KEY_SHAPES`; keys built with `shared/query-keys.ts#scopedKey`
(`[endpoint, mode, ...ids, ...extra]`) and the bootstrap seed
`client/src/lib/bootstrap-seed-keys.ts#bootstrapSeedEntries` (Rule 2, I8).

**Guard.**
- `row: cache-key-reachable` — every `queryKey: [ … ]` literal whose first
  segment is an `/api/` path must be invalidated by some write domain. The
  test puts each key in a real `QueryClient`, runs `invalidateDomains` for
  every domain but chat's catch-all `everything`, and lists the keys that were
  never marked invalid (`DERIVED_KEY_SHAPES` also counts). Non-data endpoints
  are allowlisted in the test with reasons (`/api/auth/me`, `/api/version`,
  `/api/profile-types`, `/api/oauth/authorize-info`, `/api/calendar/status`,
  `/api/calendar/sync-status`).
- `row: cache-key-template` — no template-literal keys
  (`` [`/api/liabilities/${id}/parties`] `` is a different cache slot from
  `["/api/liabilities", id, "parties"]`).
- `row: cache-key-seed-shape` — every bootstrap seed key must have the shape
  of a key some reader builds (literal keys and `scopedKey(...)` calls,
  compared by shape: endpoint, scope, ids, month, literal suffixes).

**Incidents.** Audit 2026-10-09: a person's page stayed stale after a task was
added elsewhere (`DERIVED_KEY_SHAPES`). 2026-11-27 (I8): a bootstrap that began
before a tick landed after it. Finding C of the 2026-12-01 audit: the budgets
seed `[ep, mode, …ids, month]` never lands, because the readers build
`[ep, month, mode, …ids]`.

**Open violations — unreachable keys** (Disagree: YES — a payment or an
ownership change made elsewhere does not refresh `["/api/assets", id, …]` /
`["/api/liabilities", id, …]`: `predicateForDomain` matches only the
trailing-slash form; `/api/finance/*`, `/api/notes`, `/api/memories`,
`/api/obligation-occurrences`, `/api/anomalies`,
`/api/dashboard/ai-suggestions` and the `/api/preferences/<key>` keys are
reached by no domain):
- `client/src/components/CalendarManagerPanel.tsx`: 65, 217 — open
- `client/src/components/OnboardingWizard.tsx`: 173, 292, 353 — open
- `client/src/components/OwnershipEditor.tsx`: 160, 162 — open
- `client/src/components/asset/asset-overview.tsx`: 640 — open
- `client/src/components/dashboard/ExecutiveBriefing.tsx`: 959 — open
- `client/src/components/finance/ConnectedFinance.tsx`: 155, 166, 178, 466, 583, 733, 734, 735, 736, 887, 898, 1035, 1283, 1389 — open
- `client/src/components/finance/FinanceConnectionCard.tsx`: 47, 48, 49, 50 — open
- `client/src/components/notes/NewNoteForm.tsx`: 37 — open
- `client/src/components/settings/ConnectedAppsCard.tsx`: 230 — open
- `client/src/components/workspace/NotesTabs.tsx`: 48 — open
- `client/src/pages/dashboard.tsx`: 1993 — open
- `client/src/pages/insights.tsx`: 82 — open
- `client/src/pages/liability-detail.tsx`: 716, 780, 843, 935, 1178, 3075, 3121 — open
- `client/src/pages/profile-detail.tsx`: 10224, 10229, 10342, 12161, 13017, 13324, 13403, 13404 — open
- `client/src/pages/profile-info.tsx`: 923, 930, 935, 1040, 1047, 1063 — open
- `client/src/pages/settings.tsx`: 332, 336, 340, 344, 348, 352, 356 — open
- `client/src/pages/workspace-notes.tsx`: 126 — open

**Open violations — template-literal keys:**
- `client/src/components/NotificationBell.tsx`: 115, 175 — open
- `client/src/components/workspace/WorkspaceApp.tsx`: 669 — open
- `client/src/pages/chat.tsx`: 1381, 2208 — open
- `client/src/pages/liability-detail.tsx`: 912, 1160, 2767, 2806, 2820, 2833, 2848, 3028, 3091, 3104, 3284, 3497 — open
- `client/src/pages/settings.tsx`: 145 — open
- `client/src/pages/workspace-journal.tsx`: 107 — open
- `client/src/pages/workspace-mode.tsx`: 47 — open

**Open violations — seed keys no reader builds** (finding C):
- `client/src/lib/bootstrap-seed-keys.ts`: `["/api/budgets/summary","<mode>","<ids>","<month>","hero"]`, `["/api/budgets/summary","<mode>","<ids>","<month>"]`, `["/api/budgets","<mode>","<ids>","<month>"]` — open

Not covered by a row yet: `setQueryData` exact-key patches of
`/api/stats` / `/api/dashboard-enhanced` that miss their variants
(`TaskHabitPopups.tsx` 210–220, 1402; `dashboard.tsx` 1759–1792);
`["/api/expenses", profileId, "profile-full"]` putting an id where the scope
belongs; the spreadsheet snapshot (`sheet-functions.ts` 66–128) bypasses React
Query, so no write ever invalidates it.

<a id="ai-and-sheets"></a>
## 9. AI chat, MCP, AI modes, workspace AI and spreadsheet functions

**Canonical.** The figures every screen shows: the `financeSnapshot`,
`countTasksByDay`, the balance sheet. MCP tools ARE chat tools
(`runToolDirect`, M1), so they inherit every chat item. Chat tools already on
the canon: `query_net_worth_history`, `get_profile_data`, `billDueForChat`,
`sharedDeriveLiabilityMetrics`.

**Guard.** `row: ai-money-totals` — a `.reduce(` over `.amount` in
`server/ai-engine.ts`, `server/ai-modes.ts`, `server/ai-financial-snapshot.ts`,
`server/insights-engine.ts`, `server/workspace-ai.ts`,
`server/workspace-intel.ts` and `client/src/lib/sheet-functions.ts`. The
other rows scan these files too (task-done, profile-scope, local-today,
tracker-latest, goal-progress).

**Open violations** (Disagree: YES — `get_summary` all-time sums,
`obligations.monthlyTotal` a raw sum of amounts, `get_budget_summary` with
future-dated rows, chart/report specs with raw categories):
- `client/src/lib/sheet-functions.ts`: 100 — open
- `server/ai-engine.ts`: 8181, 8196, 10632, 15349, 15422, 15779, 15780, 15793, 16106, 16152, 16439, 16453, 16490 — open
- `server/ai-financial-snapshot.ts`: 40 — open
- `server/insights-engine.ts`: 521, 539 — open

Spreadsheet functions (finding B): `=NETWORTH()`, `=ASSETS()`,
`=LIABILITIES()` read `enh.totalAssetValue` (the field is under
`financeSnapshot`), `BUDGET` / `SPENT` / `REMAINING` treat `/api/budgets` as an
array (it is `{month, budgets}`), `GOAL()` reads `targetValue` /
`currentValue` (the type has `target` / `current`) — all return 0 — and errors
are swallowed as 0 (Rule 7). Listed under rows `net-worth`, `goal-progress`,
`tracker-latest` and `ai-money-totals`; a runtime test over a fixture payload
belongs with the fix.

<a id="goal-progress"></a>
## 10a. Goal progress

**Canonical.** None yet — **to be created** as
`shared/goal-progress.ts#goalProgressPct`. Until then the row keeps the copies
from multiplying.

**Guard.** `row: goal-progress` — `(current / target)` arithmetic.

**Open violations** (Disagree: YES — clamped vs unclamped, rounded vs not,
`wellness-cards` measures from a start value):
- `client/src/components/tracker-detail/OverviewTab.tsx`: 72 — open
- `client/src/lib/sheet-functions.ts`: 113 — open
- `client/src/pages/dashboard.tsx`: 2843, 3024, 3135 — open
- `client/src/pages/trackers.tsx`: 5053 — open
- `server/ai-engine.ts`: 16278, 16477 — open
- `server/insights-engine.ts`: 297 — open
- `shared/exec-widgets.ts`: 333 — open
- `shared/wellness-cards.ts`: 610 — open

<a id="tracker-latest"></a>
## 10b. A tracker's latest reading

**Canonical.** None for "the latest reading" yet — **to be created** beside
`shared/tracker-summary.ts#summarizeTrackerToday` (which owns today's
summary). `shared/wellness-period.ts#summarize` owns a period's figure (H3).

**Guard.** `row: tracker-latest` — `t.entries[t.entries.length - 1]` and
`function pickLatest…`.

**Open violations** (Disagree: YES — "last array element" depends on the
order the storage returned; the spreadsheet sorts by timestamp):
- `client/src/lib/sheet-functions.ts`: 43 — open
- `client/src/lib/tracker-health.ts`: 147 — open
- `client/src/pages/profile-detail.tsx`: 13673, 13807 — open
- `client/src/pages/trackers.tsx`: 1075, 1345 — open
- `server/ai-engine.ts`: 8117, 18591, 18818 — open
- `server/insights-engine.ts`: 399, 576 — open
- `server/storage.ts`: 836, 966 — open
- `server/supabase-storage.ts`: 519, 582, 7693, 7731 — open

<a id="type-sets"></a>
## 10c. Type-set classification

**Canonical.** `shared/asset-value.ts#isAssetProfile` / `isAssetTabProfile` /
`isNetWorthLiabilityProfile`; `shared/liability-types.ts#isRecurringBillProfile`
(reads `type_key` AND `typeKey`); `shared/debt-payments-timeline.ts#isCalendarDebtProfile`;
`server/valuation/service.ts#isValuableProfile` (Rule 10); people:
`shared/scope.ts#PERSON_TYPES` / `isPersonType` / `isPersonLikeType`,
`shared/entity-classify.ts#offerablePeople`.

**Guard.** `row: type-sets` — a literal set or array of two or more asset /
debt / bill type names (`["vehicle", "property", …]`, `new Set(["liability",
"loan"])`); enumerations of every type (they also name people) are excluded.
`row: person-types` — a literal `["self", "person", "pet"]`-style list.
`row: recurring-bill-test` — `isRecurringBill(p.type_key)` instead of
`isRecurringBillProfile(p)`.

**Incident.** I7, 2026-11-27 (a loan-typed profile as an asset); the
2026-11-12 `HeroKPIPopups` sets that count vehicles as liabilities.

**Open violations — asset / debt type sets:**
- `client/src/components/CalendarManagerPanel.tsx`: 544, 545 — open
- `client/src/components/DocumentLinkPicker.tsx`: 47, 48 — open
- `client/src/components/ProfileSharedTabs.tsx`: 145, 146 — open
- `client/src/components/asset/asset-overview.tsx`: 101 — open
- `client/src/components/dashboard/HeroKPIPopups.tsx`: 58, 59 — open
- `client/src/components/recurring/RecurringDatesManager.tsx`: 216, 217 — open
- `client/src/pages/dashboard.tsx`: 4110 — open
- `client/src/pages/liability-detail.tsx`: 3298, 3345 — open
- `client/src/pages/profile-detail.tsx`: 447, 2040, 3781, 4072, 11322, 11907, 12015, 12086, 12127, 12255, 13283, 13483, 13492, 13860, 13899, 13920, 14150, 14156, 14187, 14198 — open
- `client/src/pages/profiles-list.tsx`: 31, 32, 33 — open
- `server/ai-engine.ts`: 836, 889, 4537, 4750, 6171, 8101, 8343, 10786, 10948, 11445, 11483, 11499, 11501, 11526, 11618, 11696, 11701, 11967, 16300, 18654, 19669, 20905 — open
- `server/routes.ts`: 5616, 5781, 6812 — open
- `server/storage.ts`: 1090, 1163 — open
- `server/supabase-storage.ts`: 1659, 2071, 2143, 2144, 2824, 2825, 2826 — open
- `shared/action-kinds.ts`: 201, 202 — open
- `shared/asset-summary-prompt.ts`: 7 — open
- `shared/calendar-occurrences.ts`: 432 — open
- `shared/cost-of-ownership.ts`: 93 — open
- `shared/entity-routes.ts`: 245 — open
- `shared/exec-widgets.ts`: 242, 257 — open
- `shared/extraction-actions.ts`: 444, 445, 447, 448, 450, 474 — open
- `shared/mcp-permissions.ts`: 157 — open
- `shared/profile-link-groups.ts`: 31, 32 — open

**Open violations — person type lists:**
- `client/src/components/DocumentLinkPicker.tsx`: 46 — open
- `client/src/components/calendar/detail/EditSeriesScreen.tsx`: 414, 415 — open
- `client/src/components/dashboard/TaskHabitPopups.tsx`: 1734 — open
- `client/src/components/recurring/RecurringDatesManager.tsx`: 215 — open
- `client/src/components/settings/GrantEditor.tsx`: 21 — open
- `client/src/lib/profileFilter.ts`: 463 — open
- `client/src/pages/dashboard.tsx`: 5529 — open
- `client/src/pages/finance.tsx`: 1229, 1845, 2285, 2381 — open
- `client/src/pages/habits.tsx`: 568 — open
- `client/src/pages/journal.tsx`: 744, 846 — open
- `client/src/pages/liability-detail.tsx`: 775, 3297 — open
- `client/src/pages/profile-detail.tsx`: 3597, 3713, 11343, 11376, 13319, 13759, 13782, 13799, 14112, 14135 — open
- `client/src/pages/profile-info.tsx`: 106 — open
- `client/src/pages/profiles-list.tsx`: 29 — open
- `client/src/pages/tasks.tsx`: 424 — open
- `client/src/pages/trackers.tsx`: 5873, 7310 — open
- `client/src/pages/workspace-journal.tsx`: 140 — open
- `server/ai-engine.ts`: 8300, 8462, 13423, 17495, 19010, 20362 — open
- `server/ai-modes.ts`: 248 — open
- `server/ai-system-tools.ts`: 73 — open
- `server/workspace-ai.ts`: 51, 90 — open
- `server/workspace-intel.ts`: 81 — open
- `shared/date-rules.ts`: 1355 — open
- `shared/domain/entity-types.ts`: 300 — open
- `shared/entity-routes.ts`: 244 — open
- `shared/expense-on-profile.ts`: 17 — open
- `shared/extraction-actions.ts`: 443 — open
- `shared/fact-lookup.ts`: 577 — open
- `shared/field-receipt.ts`: 184 — open
- `shared/mcp-permissions.ts`: 155 — open
- `shared/profile-dedup.ts`: 14 — open
- `shared/profile-field-identity.ts`: 474 — open
- `shared/profile-intent.ts`: 22 — open
- `shared/profile-link-groups.ts`: 25, 28 — open

**Open violations — recurring-bill test:**
- `client/src/components/dashboard/HeroKPIPopups.tsx`: 285 — open
- `client/src/pages/profile-detail.tsx`: 5069 — open
- `shared/registry-fields.ts`: 147 — open

<a id="duplicate-detection"></a>
## 10d. Duplicate detection

**Canonical.** `shared/duplicate-guard.ts#findPossibleDuplicates` (scores
NOTHING for `TRANSACTION_ENTITY_TYPES`, I14); a repeated REQUEST is the same
row through `client/src/lib/submission-key.ts` and `server/idempotent-id.ts`;
payments by `Idempotency-Key` (I10). Events and tasks keep their content check
(`shared/domain/dedup.ts#findDuplicate`, used by `server/routes.ts`).

**Guard.** `row: duplicate-detection` — `findDuplicateExpense(` and an
amount-and-date equality on money.

**Incident.** Owner, 2026-11-27: "Identical expenses must be allowed, just
like identical loan payments" (I14).

**Open violations** (Disagree: YES — the Finance form asks about an identical
expense the server would accept):
- `client/src/pages/finance.tsx`: 1313 — open
- `shared/domain/liability-payment.ts`: 111 — open
- `shared/expense-view.ts`: 80 — open

<a id="domain-layer"></a>
## 11. The `shared/domain/*` layer

Most of this layer is never called by the product. Its own tests pass on a
canon no screen uses. Each module is to be **wired** (the product calls it,
and the inline copy goes) or **deleted**.

| Module | Product importers | Status |
|---|---|---|
| `route-metadata.ts` | `App.tsx`, `trackers.tsx` (`pageTitleFor`) | used |
| `entity-types.ts` | `CommandSearch.tsx`; `resolveProfileTypeForCreate` via the index | used (partly) |
| `payment-classification.ts` | `trackers.tsx` (`getPaymentClassification`) | used (partly) |
| `documents-artifacts.ts` | `artifacts.tsx` (`libraryPurposeOf`) | used (partly) |
| `priority.ts` | `shared/chat-suggestions.ts` (`suggestionFor`) | used (partly) |
| `dedup.ts` | `server/routes.ts` (`findDuplicate`, `dedupRecordFrom*`) | used (partly) |
| `ownership.ts` | `resolveRequestedScope` (chat) only | unused — to be deleted or wired |
| `counts.ts` | none | unused — to be deleted or wired |
| `financial-period.ts` | none (cited in server comments) | unused — to be deleted or wired |
| `date-status.ts` | none | unused — to be deleted or wired |
| `alerts.ts`, `health.ts`, `liability-payment.ts`, `outliers.ts`, `format.ts`, `asset-grouping.ts`, `tracker-icons.ts`, `tracker-metadata.ts`, `wellness-window.ts` | none | unused — to be deleted or wired |
| `data-environment.ts` | `forEnvironment` | being replaced (structural test-data PR); not scanned |

**Guard.** `row: domain-unused-exports` — every exported function, constant,
class or enum of `shared/domain/*` must have an importer outside
`shared/domain` and outside tests (directly, or by name through
`shared/domain/index.ts`), or be listed in the baseline as
`unused — scheduled: <name>`. A NEW unused export fails; wiring or deleting
one lowers the baseline.

**Scheduled (unused) exports:**
- `shared/domain/alerts.ts`: `ALERT_SEVERITY_RANK`, `alertSeverity`, `alertScore`, `alertActions`, `alertTitle`, `buildAlert`, `consolidateAlerts`, `toNotificationSeverity` — open
- `shared/domain/asset-grouping.ts`: `ASSET_GROUP_ORDER`, `assetGroupOf`, `groupAndSortAssets` — open
- `shared/domain/counts.ts`: `ownerScopeLabel`, `getTaskCount`, `getTrackerCount`, `getRecordCount` — open
- `shared/domain/date-status.ts`: `DATE_STATUS_LABEL`, `clockFor`, `resolveDateStatus`, `nextImportantItem`, `dateInputFromTask`, `dateInputFromEvent`, `dateInputFromBill`, `dateInputFromDocument` — open
- `shared/domain/dedup.ts`: `SIMILAR_RECORD_WARNING`, `normalizeText`, `tokensOf`, `tokenSimilarity`, `dateMentionedIn`, `scoreDuplicate`, `dedupRecordFromIncome`, `dedupRecordFromProfile`, `dedupRecordFromPayment`, `collapseActivityEntries` — open
- `shared/domain/documents-artifacts.ts`: `LIBRARY_PURPOSE`, `derivationLinks`, `splitLibrary` — open
- `shared/domain/entity-types.ts`: `CANONICAL_ENTITY_TYPES`, `isCanonicalEntityType`, `ENTITY_TYPE_META`, `canonicalTypeOfProfile`, `isPersonEntity`, `classifyEntityDescription`, `PEOPLE_REGISTRY_TYPE_KEYS` — open
- `shared/domain/financial-period.ts`: `LEDGER_BUCKET_LABEL`, `dayOf`, `monthPeriodOf`, `monthPeriod`, `inPeriod`, `ledgerBucketOf`, `periodTotals`, `currentMonthActual`, `ledgerItemFromExpense`, `ledgerItemFromBillOccurrence` — open
- `shared/domain/format.ts`: `humanizeLabel`, `DEFAULT_DATE_FORMAT`, `formatUserDate`, `formatFieldValue`, `containsInternalId`, `stripInternalIds`, `looksLikeInternalId`, `displayName`, `stripFillerPreamble` — open
- `shared/domain/health.ts`: `referenceRangeFor`, `inferActivityContext`, `classifyReading`, `classifyBloodPressureReading`, `restingHeartRate`, `contextTrend`, `readingFromTrackerEntry` — open
- `shared/domain/liability-payment.ts`: `classifyLiabilityWrite`, `paymentHistoryOf`, `attachPayment`, `assetEquity`, `depreciation` — open
- `shared/domain/outliers.ts`: `DEFAULT_CEILINGS`, `detectOutliers`, `sanitizedTotal` — open
- `shared/domain/ownership.ts`: `resolveOwnership`, `describeOwner`, `visibilityFor`, `filterVisible`, `profileNameMatches`, `resolveVisibleRecords` — open
- `shared/domain/payment-classification.ts`: `isVariablePayment`, `isFixedPayment` — open
- `shared/domain/priority.ts`: `rankPriorities`, `thingsThatNeedYou` — open
- `shared/domain/route-metadata.ts`: `APP_NAME`, `TITLE_SEPARATOR`, `ROUTE_METADATA`, `LINKED_TAB_TITLES`, `routeMetaFor`, `canonicalPathFor` — open
- `shared/domain/tracker-icons.ts`: `FALLBACK_TRACKER_ICON`, `resolveTrackerIcon`, `trackerIconName` — open
- `shared/domain/tracker-metadata.ts`: `resolveTrackerMetadata`, `formatTrackerValue` — open
- `shared/domain/wellness-window.ts`: `rollingWellness`, `describeStreak` — open

<a id="pending-audit"></a>
## 12. Mutation propagation, deletion, ownership changes and navigation

Reserved for the second audit (running 2026-12-01): mutation propagation,
deletion, ownership changes and navigation. Its rows will be added to the
guard and the baseline under their own concept ids, in the same shape.

---

<a id="dependency-map"></a>
## Dependency map: who reads each derived figure

For each figure: the canonical producer, then every consumer by kind. A
consumer marked ✗ computes its own copy today (see the sections above); the
rest read the producer. Caches are the React Query keys
(`client/src/lib/cache-bus.ts`) that must be invalidated when the figure moves.
Per data type (where it is stored, every door that changes it), see
`docs/INTEGRITY_MAP.md`.

| Figure | Producer | Screens | Chat / MCP tools | AI modes / workspace AI | Spreadsheet | Caches |
|---|---|---|---|---|---|---|
| Net worth, total assets, total debt | `balanceSheetLines` → `financeSnapshot` | Hero tile and popup (`netWorthView`); ✗ FinanceWidget / drill-down (`dashboard.tsx`), ✗ HouseholdHero / ProfileSummaryGrid (`computeNetWorth`), ✗ `HubKpiStrip`, ✗ `ExecutiveBriefing` Money, ✗ Finance top cards, ✗ chat home tiles, ✗ person NetWorthStrip (`profile-detail.tsx` 11681) | `query_net_worth_history` (MCP `portol_query_net_worth_history`); ✗ `get_asset_rollup`, ✗ `get_liability_summary`, ✗ `get_profile_data` (`getProfileAssetValue`); ✗ AI briefing (`routes.ts` 3381) | ✗ AI modes "assets" block; ✗ `ai-financial-snapshot` prompt line | ✗ `NETWORTH`, `ASSETS`, `LIABILITIES` (return 0) | `/api/dashboard-enhanced`, `/api/dashboard-bootstrap`, `/api/net-worth/history`, `/api/stats` |
| Net worth change (this month, ranges) | `shared/net-worth-history.ts` over `server/net-worth-history.ts` | Popup graph, dashboard, Executive, Finance "this month" | `query_net_worth_history` | — | — | `/api/net-worth/history`, `/api/dashboard-enhanced` |
| An asset's current value | `resolveAssetValue` / `currentAssetValue` | Asset header and Value card; Assets tab; ✗ `trackers.tsx` list resolver | `get_profile_data`, `update_profile` read-back | ✗ AI modes assets block | — | `["/api/profiles", id, "detail"]`, `/api/assets/lifecycle`, ✗ `["/api/assets", id, …]` (unreachable) |
| A debt's balance, payment, APR | `shared/liability-fields.ts` | Liability page header, Liabilities list; ✗ `profile-detail.tsx` shared-liability share, ✗ `trackers.tsx` subscription cost | `get_liability_summary` (✗ totals), `add_liability_payment` receipt (`shared/payment-receipt.ts`) | — | — | `["/api/profiles", id, "detail"]`, ✗ `["/api/liabilities", id, …]` (unreachable) |
| This month's spending, by category | `financeSnapshot.totalMonthlySpend` / `spendByCategory` | Finance, dashboard Money, Executive; ✗ BudgetManager, ✗ hero budget summary, ✗ HeroKPIPopups spend popup, ✗ profile "this month" | ✗ `get_budget_summary`, ✗ `spending_analytics` (rolling 30 days), ✗ `query_expenses`, ✗ `get_summary` (all-time), ✗ chart / report specs | ✗ insights engine, ✗ `ai-financial-snapshot` | ✗ `SPENT`, `BUDGET`, `REMAINING` (return 0) | `/api/dashboard-enhanced`, `/api/expenses`, ✗ `/api/budgets/summary` (client-only; seed never lands) |
| Monthly obligation total | `financeSnapshot.monthlyObligationTotal` (`toMonthlyAmount`) | Finance; ✗ dashboard "Monthly Bills" | ✗ `get_summary` `obligations.monthlyTotal` (raw sum) | ✗ `ai-financial-snapshot` (`monthlySubs`) | — | `/api/dashboard-enhanced`, `/api/obligations` |
| Cash flow | none on the server (client-assembled) | ✗ dashboard card and drill (disagree on the same screen), ✗ `ExecutiveBriefing`, ✗ `CashFlowView`, ✗ `MoneyOverview` | ✗ `get_cashflow` / MCP `portol_get_cashflow` (projection table model) | — | ✗ `CASHFLOW` (`income - spend`) | `/api/cashflow` |
| A bill's next due date | `nextBillDate` / `rollBillsForward` | Bills & Payments, Liabilities list, bill header, Calendar; ✗ profile obligations, ✗ DrillDownDialog, ✗ BriefingPopups fallbacks | `billDueForChat`, `pay_obligation` (`shownOccurrenceToPay`) | AI modes calendar block (rolled, AM3) | — | `/api/obligations`, `/api/calendar/timeline`, `/api/notifications` |
| Open / overdue tasks | `countTasksByDay` / `isTaskOccurrenceDone` | `HubKpiStrip`, dashboard briefing, chat home; ✗ KPITaskCard and Settings (`stats.activeTasks`), ✗ `ExecutiveBriefing`, ✗ TaskHabitPopups, ✗ Tasks page split | ✗ `get_summary`, ✗ `query_tasks` (MCP `portol_query_tasks`), ✗ `life_scorecard` | ✗ AI modes tasks block, ✗ workspace-intel | — | `/api/tasks`, `/api/stats`, `/api/dashboard-enhanced`, `/api/notifications` |
| Alerts (expiring, overdue, missed) | `shared/date-rules.ts` + `dateAlertId` | Bell, Needs Attention, record pages; ✗ ExpiringWarrantiesCard, ✗ `getExpirationStatus` | notification-backed reads | — | — | `/api/notifications`, `/api/date-rules` |
| Goal progress | none yet (to be `goalProgressPct`) | ✗ dashboard (3 copies), ✗ Trackers, ✗ tracker Overview, ✗ exec widgets, ✗ wellness cards | ✗ chart spec, ✗ `life_scorecard`; `get_goal_progress` (MCP `portol_get_goal_progress`) | ✗ insights engine | ✗ `GOAL` (returns 0) | `/api/goals` |
| A tracker's latest reading | none yet | ✗ profile health cards, ✗ Trackers list, ✗ tracker health | ✗ chat context lines, ✗ profile data | ✗ insights engine (BP) | ✗ `TRACKER` (`pickLatestTrackerValue`) | `/api/trackers` |
| Profile scope | `passesProfileFilter` / `itemVisibleForSelection` / `scopeShare` | every scoped list (Rule 4); ✗ dashboard FinanceWidget, ✗ `profile-detail` owned tasks / events / bills | ✗ `get_summary`, ✗ chart / table / report specs, ✗ `refresh_ai_summary` | ✗ AI modes (`modeDataBlock` filters by source, not owner) | — | every `scopedKey` key |
