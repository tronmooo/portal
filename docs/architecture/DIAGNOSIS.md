# Portol architectural diagnosis (2026-12-02)

**Status: the primary engineering mandate** (owner, 2026-12-02: "Treat this
architectural diagnosis as Portol's primary engineering mandate, not another
collection of individual bug reports … prioritize architectural stabilization
over new feature development").

- The 100 findings, their severity, dependencies, validation and status are in
  the **remediation register**: `docs/architecture/remediation-register.json`
  (the source) and `docs/architecture/REMEDIATION_REGISTER.md` (generated from
  it by `npx tsx scripts/gen-remediation-register.ts`).
- The requirements and the order of work are in `docs/architecture/MANDATE.md`.
- This file is the diagnosis: why the defects recur. It does not change; the
  register does.

## How it was produced

Read-only: five parallel audits (data model and storage, duplicated business
logic, client state and caching, the AI layer and server structure, the test
suite) plus direct spot-checks of the most consequential claims. Nothing was
run. The clone held 115 commits (from 2026-11-30), so statements about process
cover those days. A finding is a defect in the code as written; each one is
validated again, in source, before the code it names is changed (the register
records that).

## Verdict

Portol does not need a rewrite, and it is not ordinary technical debt. It has
**four structural flaws**. Nearly every recurring bug is one of them
resurfacing.

1. **The database has no schema for the things that matter.** Balances, rates,
   payment status, recurrence, income terms and budgets live in an untyped JSON
   column (`profiles.fields`), in string tags, and in a key-value `preferences`
   table. The database cannot type, constrain, cascade or atomically update any
   of it, so every rule becomes "remember to read it through module X".
2. **There is no single write path.** Each entity is created by up to five
   independent implementations (REST route, chat tool, document executor,
   confirm-extraction route, fast and fallback paths), each with its own
   defaults, de-duplication and owner logic.
3. **The same record is copied into many client cache slots** and kept fresh
   by a hand-maintained invalidation map, with about 30 mechanisms patched on
   top.
4. **The tests exercise stand-ins, not production.** Most run against fake
   storage, hand-written fixtures and a scripted model, or regex the source
   text. The real storage class (10,754 lines) was essentially untested before
   merge.

Where the code already has one typed path, the bug class is closed:
`delete_profile_cascade` (a real transaction), `payBillOccurrence`,
`upsertJournalEntry`, `balanceSheetLines`. The remedy is to extend that
pattern, one entity at a time, and remove what it replaces.

`CLAUDE.md` grew to 3,101 lines and about 200 prose rules because the
structure enforces nothing. It is a symptom. It shrinks as rules become
constraints, types, command services and lint rules.

## Why thousands of passing tests did not prevent this

| What the suite proves | What it cannot prove |
|---|---|
| Pure shared logic on the cases someone thought of | That `SupabaseStorage` queries are right |
| A route handler calls the right helper, given a cooperative fake | That client and server agree on response shapes |
| A component renders hand-made JSON | That the in-memory, fake and real storages behave alike |
| A specific string is present or absent in a specific file | That the real model picks the tool the test scripted |
| A past incident does not recur in its exact form | Anything about a variant the regex does not spell |

Measured (2026-12-02): 709 test files, about 8,900 cases. 163 test pure
helpers; 180 read source as text; 151 mock storage or the model; one test
constructed the real `SupabaseStorage`. Four storage implementations existed
(production, `MemStorage`, the route-harness fake, per-test stubs); five test
doubles answered any unknown storage method with `[]`. The first Phase 0 change
proved the point: making the payment lock fail closed turned 19 tests red,
all of them tests that had been passing through the "proceed without the lock"
branch because their fake never granted a lock.

## The four flaws, with the evidence that defines each

### 1. Data model

- `profiles` is one table for people, pets, assets, loans, accounts,
  subscriptions and bills; the data is `fields: z.record(z.string(), z.any())`
  (`shared/schema.ts`). 69 alias spellings fold into 14 canonical keys
  (`shared/profile-field-canon.ts`).
- About 42 tag conventions carry money, dates and foreign keys as strings
  (`income-stop:paused:<day>`, `recur:`, `rskip:`, `payment:<id>`,
  `income-link:<id>`), with no index and no constraint.
- `preferences(user_id, key, value text)` stands in for about 13 entities:
  budgets, asset valuations, characteristic definitions and values, content
  versions, AI modes and memories, MCP connections, dismissed alerts, locks.
- Paying a bill is up to eight sequential network writes with no transaction.
  "Paid" lives in two stores written separately.
- About 14 different ways for one record to point at another.

### 2. Write paths

- Task, expense, event, income, profile, tracker entry, bill, goal and habit
  each have a REST handler and a chat tool that build the row themselves and
  call storage directly; documents and confirm-extraction add a third and a
  fourth. Their de-duplication, defaults, owner resolution and side effects
  differ (a habit ticks from a chat log but not from the form).
- The chat agent is "the model free-forms, then patches fix it": a ~146 KB
  prompt, 156 tools, 34 regex "intent" modules, up to five corrective
  re-prompts and 18 reply rewrites. The validate → execute → verify → ledger
  pipeline exists in four copies with different guards. About 40 write tools
  had no read-back.

### 3. Calculations and client state

- One snapshot ships four incomes and four "out" figures; screens subtract
  different pairs (five formulas for "cash flow this month", four definitions
  of "spent this month", about ten "next due date" functions, four streak
  algorithms, 22 rounding helpers in three algorithms).
- "Today" is the user's day in most places, UTC in some, the host's zone in
  shared code that runs on both sides, and Los Angeles by default.
- 952 inline query-key literals and no key factory; one task is held in at
  least nine cache slots; freshness is a hand-kept map of 139 entries.

### 4. Verification

See the table above. In addition: no linter (`npm run lint` is
`tsc --noEmit`), no coverage, tests not type-checked, no client–server response
contract (57% of `useQuery` generics are `any`), a pre-push contract gate that
tested the deployed build rather than the commit, and one shared production
smoke account as the test environment.

## The plan

Each phase preserves intended behaviour, lands in small verifiable changes and
REMOVES what it replaces.

| Phase | What | Closes |
|---|---|---|
| 0 | Stop silent data loss: preference reads and writes fail loudly; locks fail closed with an owner token; the chat fallback writes nothing; server-owned preference rows cannot be written through the generic route; test doubles stop answering unknown calls | F10–F14, F17, F56, F57, F92 |
| 0b | Storage conformance on real Postgres (the isolated stack), run on every push and pull request | F90, F91 |
| 1 | `server/commands/<entity>.ts`: one function per intent with an explicit context (user, timezone, owner, source, idempotency key); REST, chat, MCP and documents become thin callers. Order: expense, task, event, income, tracker entry, bill, profile, goal, habit | F58–F72, F74–F77 |
| 2 | Typed schema: payments first (one Postgres function, an occurrences table, typed liability columns, `expenses.payment_id`), then income, then recurrence series, then preferences-as-tables by blast radius | F1–F9, F15–F16, F18–F30 |
| 3 | One definition per number: one `PeriodCashFlow`, one net worth, one clock that is always passed, one `Day` type, one money type and rounding | F31–F55 |
| 4 | Client cache: a key factory, one read function, cached data carries the version it was read at, no seeding of one response into many keys, one optimistic helper | F78–F89 |
| Throughout | ESLint replaces regex guards as each area lands; tests are type-checked; response schemas shared by server and client; `MemStorage` retired as a behavioural double; `CLAUDE.md` shrinks | F93–F100 |

## Verification standard

A finding is closed only when, for the affected entity, creating, updating,
deleting and otherwise changing it through every supported door (screen/API,
AI Chat, document extraction, MCP) produces equivalent stored rows and
consistent downstream figures, on the isolated real database, including
concurrency, retries, interrupted operations, cross-profile isolation,
cascading deletion, timezone boundaries and failed writes — on the exact
candidate commit, followed by a production smoke check. A unit test passing
closes nothing. The register's `status` values say which of these a finding
has reached.
