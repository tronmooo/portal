# Remediation register

Generated from `docs/architecture/remediation-register.json` by `npx tsx scripts/gen-remediation-register.ts`. **Edit the JSON, not this file.**
The diagnosis these findings come from is `docs/architecture/DIAGNOSIS.md`; the rules for working them are `docs/architecture/MANDATE.md`.

## Progress

| Status | Findings | Meaning |
|---|---|---|
| open | 89 | Not started |
| in_progress | 2 | Work has begun; the old implementation still exists |
| fixed | 4 | Code changed and covered by automated tests on this commit; not yet shown on a real database |
| verified_isolated | 5 | Shown on the isolated real-Postgres stack on the candidate commit (the evidence is named) |
| verified_production | 0 | Also confirmed by the production smoke check after deploy |
| closed | 0 | verified_production AND the implementation it replaced is deleted |

Validated in source: 22 of 100. Not a defect: 0.

| Phase | What | Open | In progress | Fixed | Verified (isolated) | Verified (production) | Closed |
|---|---|---|---|---|---|---|---|
| 0 | Stop silent data loss | 0 | 0 | 4 | 5 | 0 | 0 |
| 1 | One write path per entity (command services) | 24 | 1 | 0 | 0 | 0 | 0 |
| 2 | Typed schema for money, recurrence and relationships | 23 | 0 | 0 | 0 | 0 | 0 |
| 3 | One definition per calculated figure | 22 | 0 | 0 | 0 | 0 | 0 |
| 4 | Client cache and synchronization | 11 | 0 | 0 | 0 | 0 | 0 |
| 0b | Real-database storage conformance | 1 | 1 | 0 | 0 | 0 | 0 |
| T | Verification and process, throughout | 8 | 0 | 0 | 0 | 0 | 0 |

## Severity

- **S1** — Silent data loss, a wrong or duplicated money record, or a success message for something not saved (25)
- **S2** — Inconsistent figures or behaviour between screens or doors (67)
- **S3** — Structure that lets S1/S2 defects recur (maintainability, verification) (8)

## A. Data model and storage

| ID | Sev | Phase | Finding | Evidence | Depends on | Validation | Status | Change | Verification evidence |
|---|---|---|---|---|---|---|---|---|---|
| F1 | S2 | 2 | One profiles table holds every kind of record; its data is an untyped JSON bag | shared/schema.ts (insertProfileSchema: fields z.record(z.string(), z.any())) |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F2 | S2 | 2 | 69 alias spellings for 14 canonical profile field keys, folded at write and re-probed at read | shared/profile-field-canon.ts CANONICAL_ALIASES | F1 | reported | **open** |  |  |
| F3 | S1 | 2 | The payment path writes the balance under alias keys, not the canonical one | server/liability-payments.ts (currentBalance / remainingBalance / loanBalance writes) | F1, F2 | reported | **open** |  |  |
| F4 | S2 | 2 | An interest rate's unit is a sibling JSON key; unmarked rows are guessed | shared/liability-fields.ts normalizeAnnualRate, RATE_UNIT_KEY | F1 | reported | **open** |  |  |
| F5 | S2 | 2 | Two type discriminators on a profile (type has both loan and liability; type_key) | shared/schema.ts profile type enum; type_key | F1 | reported | **open** |  |  |
| F6 | S1 | 2 | Ledgers embedded in a row are silently truncated (40 payment keys, 200 balance-history, 120 occurrence marks, 60 valuations) | server/liability-payments.ts claimPaymentKey; shared/finance-accounts.ts; shared/recurrence.ts; server/valuation/storage-codec.ts | F1 | reported | **open** |  |  |
| F7 | S1 | 2 | 'Paid' has two stores (occurrence stamp in fields, row in liability_payments) written separately | server/liability-payments.ts payBillOccurrence header | F9 | reported | **open** |  |  |
| F8 | S1 | 2 | claimBillOccurrence answers already-paid after four retries without checking the status | server/supabase-storage.ts claimBillOccurrence (final return) | F7 | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F9 | S1 | 2 | Paying a bill is up to eight sequential network writes with no transaction | server/liability-payments.ts payBillOccurrence ('There are no DB transactions available here') |  | reported | **open** |  |  |
| F10 | S1 | 0 | The payment lock failed open: no lock in time, the payment ran anyway | server/liability-payments.ts applyLiabilityPayment / acquirePaymentLock |  | validated — Re-read in source 2026-12-02 | **verified_isolated** | applyLiabilityPayment takes the lock through withUserLock and fails closed with LockBusyError: a payment that cannot get the lock is not recorded (server/liability-payments.ts, server/user-lock.ts). 19 payment tests had been passing through the old no-lock branch; their fakes now grant a real lock | tests/isolated/storage-conformance.ts (payments section) on the isolated Postgres stack, 2026-12-02: six concurrent payments on one loan leave six ledger rows, the month's interest charged once and the stored balance equal to the start less the principal; a payment that cannot get the lock writes no row and moves no balance (on the previous code that payment was recorded). Integrity scenarios money.loan-payments, money.bill-cycle, money.autopay, money.deleted-bill-history and concurrency.* pass on the same commit (15 of 15) |
| F11 | S1 | 0 | releaseUserLock deleted the lock row with no owner token | server/supabase-storage.ts releaseUserLock |  | validated — Re-read in source 2026-12-02 | **verified_isolated** | acquireUserLock writes a unique claim token; releaseUserLock deletes only the row carrying this request's token (server/supabase-storage.ts) | tests/isolated/storage-conformance.ts on the isolated Postgres stack, 2026-12-02: 14 of 14 pass on this change; the same script against the previous server/supabase-storage.ts fails 4 (failed read answered, failed write answered, stranger's release freed the lock, late release freed the successor's lock) |
| F12 | S2 | 0 | The lock loop was hand-copied in nine files with different waits and failure behaviour | server/record-details.ts, content-versions.ts, ai-modes.ts, ai-memory.ts, mcp-connections.ts, notification-service.ts, liability-payments.ts, mcp-routes.ts, supabase-storage.ts withOwnerSetLock | F11 | validated — Re-read in source 2026-12-02 | **verified_isolated** | One helper, server/user-lock.ts withUserLock, used by every waiting lock: record-details, content-versions, ai-modes, ai-memory, mcp-connections, notification-service, liability-payments, mcp-routes and withOwnerSetLock in server/supabase-storage.ts (re-entrancy kept). The dismissed-alerts and payment paths failed open; they fail closed. Three try-once claims remain by design (statement import, backup import, MCP token sweep: already running means refuse or skip, never proceed) | tests/isolated/storage-conformance.ts (17 of 17, real Postgres) and integrity scenarios concurrency.owner-set-replace, ui-profiles.asset-ownership and assets.* on the isolated stack, 2026-12-02; tests/owner-set-lock-reentrant.test.ts; tests/phase0-no-silent-data-loss.test.ts |
| F13 | S1 | 0 | setPreference discarded every error | server/supabase-storage.ts setPreference |  | validated — Re-read in source 2026-12-02 | **verified_isolated** | setPreference checks every result and throws; a concurrent first insert falls back to update (server/supabase-storage.ts) | tests/isolated/storage-conformance.ts on the isolated Postgres stack, 2026-12-02: 14 of 14 pass on this change; the same script against the previous server/supabase-storage.ts fails 4 (failed read answered, failed write answered, stranger's release freed the lock, late release freed the successor's lock). Unit: tests/phase0-no-silent-data-loss.test.ts |
| F14 | S1 | 0 | getPreference answered null on a read error; read-modify-write helpers then wrote the empty result back | server/supabase-storage.ts getPreference; server/ai-modes.ts readModes; server/ai-memory.ts change; server/content-versions.ts keepVersionBeforeWrite |  | validated — Re-read in source 2026-12-02 | **verified_isolated** | getPreference throws on a read error (absent row is still null); getPreferenceStrict is now the same read, so every read-modify-write helper is strict (server/supabase-storage.ts) | tests/isolated/storage-conformance.ts on the isolated Postgres stack, 2026-12-02: 14 of 14 pass on this change; the same script against the previous server/supabase-storage.ts fails 4 (failed read answered, failed write answered, stranger's release freed the lock, late release freed the successor's lock) |
| F15 | S2 | 2 | preferences (text key-value) stands in for about 13 real entities with no foreign key, cascade or version | tests/isolated/schema.sql preferences; budget:, valuation:, details:, versions:, ai_modes, mcp_connections … |  | reported | **open** |  |  |
| F16 | S2 | 2 | Deleting a profile never deletes its valuation rows; forgetVersions is not called from chat deletes | server/supabase-storage.ts deleteProfile; server/routes.ts forgetVersions call sites | F15 | reported | **open** |  |  |
| F17 | S1 | 0 | PUT /api/preferences/:key let a client write budget:, valuation: and lock: rows | server/routes.ts PREF_KEY_PREFIX_DENY |  | validated — Re-read in source 2026-12-02 | **fixed** | PUT /api/preferences/:key refuses lock:, budget:, budget-drop:, valuation:, valuation-history:, valuation-understanding:, profile_ai_ and imported-backup: (server/routes.ts). Still a denylist: becomes an allowlist when these rows move to tables (F15) | tests/phase0-no-silent-data-loss.test.ts (real route; fails on the previous code) |
| F18 | S2 | 2 | Income terms, pause/end, links and shares are tag strings holding money, dates and ids | shared/income-status.ts |  | reported | **open** |  |  |
| F19 | S1 | 2 | Task recurrence is nine tag prefixes with no series id; a failed spawn of the next occurrence is only logged | shared/recurrence.ts; server/supabase-storage.ts updateTask |  | reported | **open** |  |  |
| F20 | S2 | 2 | Recurrence is encoded five or six different ways across tasks, events, bills, incomes, habits and loan_amortization | shared/recurrence.ts, shared/recurring-dates.ts, profile fields, incomes.frequency, habits columns | F19 | reported | **open** |  |  |
| F21 | S2 | 2 | Expense-to-payment links are tags; finding one scans every expense | server/liability-payments.ts (payment:/payment-cost: tags) | F9 | reported | **open** |  |  |
| F22 | S2 | 2 | A paycheck belongs to its income through free-text notes or a name match; there is no income_id | shared/income-ledger.ts; server/income-sources.ts | F18 | reported | **open** |  |  |
| F23 | S1 | 2 | Confirming income is read-check-create with no lock or unique constraint | server/income-sources.ts | F22 | reported | **open** |  |  |
| F24 | S2 | 1 | Read paths write (getAccounts, getHabits, name healing; a GET fires an un-awaited updateProfile) | server/supabase-storage.ts getAccounts, getHabits; server/routes.ts profile-bootstrap |  | reported | **open** |  |  |
| F25 | S1 | 1 | getObligations discards the error on its payments query and turns a failed links read into an empty list | server/supabase-storage.ts getObligations |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F26 | S1 | 2 | Profile delete is atomic for one profile only; children are deleted before the parent's transaction | server/supabase-storage.ts deleteProfile |  | reported | **open** |  |  |
| F27 | S2 | 1 | Optimistic concurrency is opt-in: no expectedUpdatedAt, no check | server/supabase-storage.ts assertNoWriteConflict; server/stored-row-write.ts |  | reported | **open** |  |  |
| F28 | S2 | 2 | About 14 ways for one record to point at another (arrays, generated owner column, link tables, ids in fields, tags, notes, preference keys) | tests/isolated/schema.sql; server/supabase-storage.ts | F1, F15 | reported | **open** |  |  |
| F29 | S2 | 2 | Soft delete and is_test are per-query conventions, not carried by every select | server/supabase-storage.ts (regex estimate: 49 and 35 of 69 selects) |  | reported | **open** |  |  |
| F30 | S2 | 2 | Money has four representations; toCents returns dollars; mappers coerce garbage to 0; 29 tables have no CREATE TABLE in migrations/ | shared/schema.ts toCents; server/supabase-storage.ts row mappers; migrations/ |  | reported | **open** |  |  |

## B. Calculations

| ID | Sev | Phase | Finding | Evidence | Depends on | Validation | Status | Change | Verification evidence |
|---|---|---|---|---|---|---|---|---|---|
| F31 | S2 | 3 | The net-worth guard is evaded by inline subtraction in four places | client/src/components/hub/HubKpiStrip.tsx; client/src/pages/profile-detail.tsx NetWorthStrip; server/routes.ts ai summary; client/src/components/dashboard/ExecutiveBriefing.tsx |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F32 | S2 | 3 | A third balance sheet on the person page with its own 'missing share = 100%' default | client/src/pages/profile-detail.tsx NetWorthStrip | F31 | reported | **open** |  |  |
| F33 | S2 | 3 | A second net-worth engine for connected accounts; the Finance page mounts both | shared/finance-calc.ts calculateNetWorth; client/src/pages/finance.tsx | F31 | reported | **open** |  |  |
| F34 | S2 | 3 | The asset page and net worth read different stores for an asset's value | shared/net-worth.ts vs shared/valuation/context.ts | F15 | reported | **open** |  |  |
| F35 | S2 | 3 | resolveAssetValue walks about 50 alias keys and falls back to purchase price; bare fields still passed at five call sites | shared/asset-value.ts | F1, F2 | reported | **open** |  |  |
| F36 | S1 | 3 | Sheet formulas read the dashboard payload at the wrong level (NETWORTH() = 0) and turn failed requests into zeros | client/src/lib/sheet-functions.ts |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F37 | S2 | 3 | One snapshot ships four incomes and four 'out' figures | server/supabase-storage.ts getDashboardEnhanced financeSnapshot |  | reported | **open** |  |  |
| F38 | S2 | 3 | Five formulas for 'cash flow this month' | HubKpiStrip.tsx, ExecutiveBriefing.tsx, dashboard.tsx (two), sheet-functions.ts | F37 | reported | **open** |  |  |
| F39 | S2 | 3 | 'Spent this month' has four definitions | dashboard.tsx BudgetManager; server/ai-financial-snapshot.ts; server/ai-engine.ts get_budget_summary; shared/cash-flow-period.ts | F37 | reported | **open** |  |  |
| F40 | S2 | 3 | Chat still uses the legacy monthly-equivalent income | server/ai-engine.ts sumMonthlyIncomeNow call sites | F37 | reported | **open** |  |  |
| F41 | S2 | 3 | Chat's subscription total counts paused and ended bills | server/ai-financial-snapshot.ts |  | reported | **open** |  |  |
| F42 | S1 | 3 | Semimonthly pay is generated every 15 days but valued at 24 a year | shared/obligation-windows.ts (semimonthly: 15) |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F43 | S2 | 3 | The Finance tab recomputes the month's cash flow in the browser while the dashboard reads the server's | client/src/pages/finance.tsx; client/src/lib/cash-trend.ts | F37 | reported | **open** |  |  |
| F44 | S2 | 3 | The loan page has its own readTerms where 'remaining' falls back to the original term | client/src/pages/liability-detail.tsx readTerms | F1 | reported | **open** |  |  |
| F45 | S2 | 2 | Two loan models: a stored loan_amortization table matched to loans by name, beside the derived schedule | client/src/pages/finance.tsx; server/supabase-storage.ts loan_amortization |  | reported | **open** |  |  |
| F46 | S2 | 3 | About ten 'next due date' functions with two month-stepping rules; the 31st drifts to the 28th in one | shared/obligation-windows.ts nextOccurrenceDay; shared/bills-timeline.ts; shared/loan-facts.ts … | F20 | reported | **open** |  |  |
| F47 | S2 | 3 | 22 round-to-cents helpers in three algorithms; eleven use the EPSILON form rule I20 calls wrong | shared/cash-flow-period.ts, shared/income-ledger.ts, shared/asset-relationships.ts … |  | reported | **open** |  |  |
| F48 | S2 | 3 | UTC 'today' in business logic | shared/obligation-windows.ts; server/storage.ts; client/src/pages/finance.tsx … |  | reported | **open** |  |  |
| F49 | S2 | 3 | Host-zone day keys in shared code that runs on both sides | shared/tracker-summary.ts; shared/liability-calc.ts; shared/attention.ts … | F48 | reported | **open** |  |  |
| F50 | S2 | 1 | Los Angeles is the default zone for every user; the X-Timezone header is unvalidated; timezone rides on (storage as any)._timezone | shared/timezone.ts; server/routes.ts |  | reported | **open** |  |  |
| F51 | S2 | 3 | Document expiry computed from UTC midnight in milliseconds | client/src/pages/profile-detail.tsx | F48 | reported | **open** |  |  |
| F52 | S2 | 3 | A warranties card bypasses the date-rule engine with its own window | client/src/pages/dashboard.tsx |  | reported | **open** |  |  |
| F53 | S2 | 3 | Four streak algorithms; the tracker list's version shows 1 where the tracker page shows 12 | client/src/pages/trackers.tsx vs shared/streak.ts |  | reported | **open** |  |  |
| F54 | S2 | 3 | Chat's 'recent expenses' takes the last five of a newest-first list (the oldest) | server/ai-engine.ts |  | reported | **open** |  |  |
| F55 | S2 | 2 | Names decide money (word lists decide whether a linked liability reduces equity); 372 of 1,766 shared exports are unused, including dead 'canonical' helpers | shared/asset-relationships.ts; shared/domain/* | F28 | reported | **open** |  |  |

## C. AI layer and server structure

| ID | Sev | Phase | Finding | Evidence | Depends on | Validation | Status | Change | Verification evidence |
|---|---|---|---|---|---|---|---|---|---|
| F56 | S1 | 0 | Any error in the chat tool loop returned a keyword parser that wrote again | server/ai-engine.ts processMessageInner catch → fallbackParse |  | validated — Re-read in source 2026-12-02 | **fixed** | A failed chat turn returns failedTurnReply: it writes nothing; what the turn saved before failing is reported from its own operations with the mutation manifest (server/ai-engine.ts) | tests/phase0-no-silent-data-loss.test.ts (POST /api/chat with the model unavailable; fails on the previous code). NOT yet shown on the isolated stack with a model that fails mid-turn |
| F57 | S1 | 0 | The fallback parser bypassed every guard and the undo ledger; the amount was the first number in the message | server/ai-engine.ts fallbackParse | F56 | validated — Re-read in source 2026-12-02 | **fixed** | fallbackParse is deleted. Only the read-only 'open my <document>' lookup remains in the failure path (server/ai-engine.ts) | tests/phase0-no-silent-data-loss.test.ts |
| F58 | S2 | 1 | autoLinkToProfiles returns on its first line, yet ten callers still rely on it | server/ai-engine.ts autoLinkToProfiles |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F59 | S1 | 1 | The journal fast path writes around the journal service and can reply 'saved for <name>' when no profile matched | server/ai-engine.ts tryFastPath |  | reported | **open** |  |  |
| F60 | S1 | 1 | Ownership is written twice and the second write is swallowed (task, expense, goal, income, notes) | server/ai-engine.ts linkProfileTo call sites; server/content-service.ts |  | reported | **open** |  |  |
| F61 | S2 | 1 | Tasks have three writers with two de-duplication algorithms | server/routes.ts POST /api/tasks; server/ai-engine.ts create_task; server/action-executor.ts |  | reported | **open** |  |  |
| F62 | S2 | 1 | Expenses get a different category, rounding and idempotency by door; two functions named guessExpenseCategory | server/routes.ts POST /api/expenses; server/ai-engine.ts create_expense; shared/expense-category-guess.ts; shared/document-purpose.ts |  | reported | **open** |  |  |
| F63 | S2 | 1 | Events: a 15-line REST handler and a 421-line chat case with different side effects | server/routes.ts POST /api/events; server/ai-engine.ts create_event |  | reported | **open** |  |  |
| F64 | S2 | 1 | 'Same name, same owner updates the income source' exists only in chat | server/ai-engine.ts log_income; server/routes.ts POST /api/incomes; server/action-executor.ts |  | reported | **open** |  |  |
| F65 | S2 | 1 | Duplicate profile: REST answers 409, chat merges into the existing record | server/routes.ts POST /api/profiles; server/ai-engine.ts create_profile |  | reported | **open** |  |  |
| F66 | S2 | 1 | A habit ticks from a chat log but not from the form (syncHabitsForTrackerLog is called only from ai-engine) | server/ai-engine.ts log_tracker_entry; server/routes.ts POST tracker entries |  | reported | **open** |  |  |
| F67 | S1 | 1 | Chat invents a bill's due date when none was given | server/ai-engine.ts create_obligation |  | validated — Re-read 2026-12-02 (server/ai-engine.ts create_obligation). Two cases: a monthly, quarterly or yearly bill with no date takes today's day of the month one period out and the tool result carries a note saying so (a deliberate earlier fix, 'BUG-H'); any other frequency with no date silently takes today + 30 days. AWAITING OWNER DECISION: ask for the due day, or keep the disclosed assumption. Not changed | **open** |  |  |
| F68 | S2 | 1 | confirm-extraction is a 1,213-line fourth writer; the document executor saves journals with mood neutral | server/routes.ts /api/chat/confirm-extraction; server/action-executor.ts |  | reported | **open** |  |  |
| F69 | S2 | 1 | The validate → execute → verify → ledger pipeline exists in four copies with different guards | server/ai-engine.ts tool loop, runBulkLogPath, runToolDirect, quickLogEntry |  | reported | **open** |  |  |
| F70 | S2 | 1 | About twelve hand-maintained per-tool lists; the two read-only lists disagree on 25 names | server/ai-engine.ts READ_ONLY_TOOLS vs inline readOnlyToolNames; TOOL_ENTITY … | F69 | reported | **open** |  |  |
| F71 | S1 | 1 | 46 chat write tools answer success with no read-back; a failed read-back stays a success | server/ai-envelope.ts TOOL_ENTITY, finalizeToolResult | F69 | validated — Re-read 2026-12-02 (server/ai-envelope.ts): 'Tools absent from this map still get the envelope … but no verification'; a read-back that throws sets readFailed / rows = null and the result stays a success | **in_progress** | (1) A read-back that could not run is reported: verification.read_back 'failed', unconfirmed: true and a note the reply must pass on (it used to answer like a confirmed save). (2) create_note, update_note and delete_note are read back as artifacts. (3) The 45 write tools still without a read-back are enumerated with their reasons in WRITE_TOOLS_WITHOUT_READ_BACK (server/ai-envelope.ts) and their results carry verification.read_back 'none'; a guard fails on a write tool that is in neither list and on that list growing. REMAINING: give those 45 a read-back, by entity, as each moves to a command service (Phase 1) | tests/ai-envelope-read-back.test.ts (fails on the previous envelope); tests/ai-envelope.test.ts. NOT yet shown on the isolated stack: the chat shard in CI runs the note tools against real Postgres with a model |
| F72 | S1 | 1 | Retry safety hashes the model's own wording; the chat idempotency cache is an in-memory map | shared/ai-operation-ids.ts; server/routes.ts idempotencyCache |  | reported | **open** |  |  |
| F73 | S3 | 1 | Up to five corrective re-prompts per message, each triggered by an English-only regex over the model's prose | server/ai-engine.ts tool loop retries | F69 | reported | **open** |  |  |
| F74 | S2 | 1 | Six or more ways to resolve a name to a profile in one file | server/ai-engine.ts matchProfileByName, safeMatchEntity, nameLooselyMatches, pickProfileByName, resolveForProfile |  | reported | **open** |  |  |
| F75 | S2 | 1 | The prompt's data is truncated but labelled complete, and is not refreshed after a write in the same turn | server/ai-engine.ts context builder, cachedSystem |  | reported | **open** |  |  |
| F76 | S2 | 1 | A new record's owner and the request's timezone come from invisible ambient context | server/supabase-storage.ts resolveOwnersAndValidate; server/routes.ts _timezone | F50 | reported | **open** |  |  |
| F77 | S2 | 1 | Rate limits and several duplicate guards are per-instance maps; a new route has up to nine hand-kept path lists to join | server/routes.ts rateLimitMap, recentObligationCreates, READONLY_POST_PATHS … |  | reported | **open** |  |  |

## D. Client state and caching

| ID | Sev | Phase | Finding | Evidence | Depends on | Validation | Status | Change | Verification evidence |
|---|---|---|---|---|---|---|---|---|---|
| F78 | S2 | 4 | The read breaker and tombstone filter run only in the default queryFn; 276 of 312 queries bypass them | client/src/lib/queryClient.ts |  | reported | **open** |  |  |
| F79 | S2 | 4 | The global mutation safety net is replaced by the 220 of 230 mutations that define their own onSuccess | client/src/lib/queryClient.ts defaultOptions.mutations |  | reported | **open** |  |  |
| F80 | S2 | 4 | Chat writes use raw fetch and never touch the write clock | client/src/lib/chat-stream.ts |  | reported | **open** |  |  |
| F81 | S2 | 4 | Opening a profile seeds about ten other cache keys with no write-clock check | client/src/pages/profile-detail.tsx profile-bootstrap seeding |  | reported | **open** |  |  |
| F82 | S2 | 4 | Bootstrap obligations are capped at 100 and seeded into the full-list key | server/routes.ts dashboard-bootstrap; client/src/lib/bootstrap-seed-keys.ts |  | reported | **open** |  |  |
| F83 | S2 | 4 | A persisted 100-row shell is restored as the whole list; its marker is written and never read | client/src/lib/queryClient.ts persist / hydrate |  | reported | **open** |  |  |
| F84 | S3 | 4 | No query-key factory: 952 inline key literals, 31 key shapes for profiles, one task in at least nine slots | client/src |  | reported | **open** |  |  |
| F85 | S2 | 4 | Preference queries are keyed outside the preferences domain; /api/notes is in no domain | client/src/lib/cache-bus.ts | F84 | reported | **open** |  |  |
| F86 | S2 | 4 | 'Delete all data' resets the server's version counters but not the client's persisted ones | server/supabase-storage.ts deleteAllUserData; client/src/pages/settings.tsx |  | reported | **open** |  |  |
| F87 | S2 | 1 | A REST write that fails after partly writing reports nothing to other instances or the client | server/routes.ts write barrier (statusCode >= 400) |  | reported | **open** |  |  |
| F88 | S2 | 4 | Hand-written optimistic updates: insert ignores scope, the flag is never cleared, rollback restores whole lists; three central helpers have no callers | client/src/pages/finance.tsx; client/src/lib/queryClient.ts; client/src/lib/cache-bus.ts | F84 | reported | **open** |  |  |
| F89 | S3 | 4 | About 30 mechanisms can change what a screen shows; 102 staleTime overrides; profile-detail.tsx has 174 useState and 61 useMutation | client/src/lib/*; client/src/pages/profile-detail.tsx |  | reported | **open** |  |  |

## E. Tests and process

| ID | Sev | Phase | Finding | Evidence | Depends on | Validation | Status | Change | Verification evidence |
|---|---|---|---|---|---|---|---|---|---|
| F90 | S1 | 0b | The real SupabaseStorage was essentially untested before merge | tests/ (one test constructed it) |  | validated — Re-read 2026-12-02: one test constructed the real class (tests/request-memo-reuse.test.ts) | **in_progress** | tests/isolated/storage-conformance.ts drives the real SupabaseStorage against the isolated Postgres (preferences, locks, concurrent payments on one loan: concurrency, failed reads and writes, isolation between accounts) and runs in CI on every push and pull request (.github/workflows/integrity-isolated.yml, a step of the money-accounts shard). REMAINING: a section per entity as each moves to a command service | tests/isolated/storage-conformance.ts |
| F91 | S2 | 0b | Four storage implementations; MemStorage diverges in behaviour (no tracker de-duplication, no recurring spawn, hard deletes) | server/storage.ts MemStorage | F90 | reported | **open** |  |  |
| F92 | S1 | 0 | Test doubles answered any unknown storage method with an invented value (the route harness and 58 per-test proxies) | tests/helpers/route-harness.ts; `new Proxy(... : async () => [])` in 56 test files (counted 2026-12-02) |  | validated — Re-read in source 2026-12-02 | **fixed** | tests/helpers/route-harness.ts throws on a storage method it does not model. Every per-test double (58 files) is built with tests/helpers/strict-double.ts: a method that is neither modelled nor declared (empty / noop / absent, by name) throws. No catch-all remains; tests/strict-double.test.ts scans tests/ and fails on a new one (its allowlist is empty). Converting them showed tests that could not fail: writes that 'succeeded' into nothing (createObligation, createTracker, createExpense, updateEvent, deleteDocument), a lock answered undefined in four valuation tests, a single-row read answered []. Those are modelled now | tests/strict-double.test.ts; tests/phase0-no-silent-data-loss.test.ts; the local suite (694 files, 10,074 tests) passes on strict doubles with no test or assertion removed. A test-infrastructure finding: its real-database counterpart is F90 (tests/isolated/storage-conformance.ts) |
| F93 | S2 | T | Test code is not type-checked; DOM fixtures are untyped | tsconfig.json; vitest.config.ts |  | reported | **open** |  |  |
| F94 | S2 | T | No client–server response contract: 57% of useQuery generics are any | client/src; server/routes.ts res.json |  | reported | **open** |  |  |
| F95 | S3 | T | 180 test files read source as text; guards pin spellings, miss variants and break on refactors | tests/architecture-guards.test.ts and others | F99 | reported | **open** |  |  |
| F96 | S2 | T | The pre-push contract gate tests the deployed production build, not the commit being pushed | tests/smoke/fixture/account.ts API_BASE; .githooks/pre-push | F90 | reported | **open** |  |  |
| F97 | S3 | T | CLAUDE.md said the integrity run runs after every deploy and nightly; it has been on-demand only since 2026-11-29 | CLAUDE.md 'Integrity run rules'; .github/workflows/integrity.yml |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F98 | S3 | T | The committed integrity map records zero verified doors of 216 | docs/INTEGRITY_MAP.md |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F99 | S3 | T | No linter and no coverage: npm run lint is tsc --noEmit | package.json |  | validated — Re-read in source 2026-12-02 | **open** |  |  |
| F100 | S3 | T | Tests are organised by incident and append-only (one tests a copy of a function defined inside the test); 95 commits landed in a day with auto-merge as the only reviewer | tests/utils.test.ts; git log |  | reported | **open** |  |  |
