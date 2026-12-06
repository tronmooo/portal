# Source-derived test architecture

Owner, 2026-12-05: "a comprehensive, automatically maintained testing
architecture that inventories every supported operation in Portol directly
from the source code … The objective is to prove that Portol consistently
stores the correct information, assigns it to the correct owner, calculates it
correctly, displays it everywhere it belongs, and maintains those guarantees
throughout its entire lifecycle."

This directory is the top of that architecture. It does not replace anything:
every existing suite (`npx vitest run`, the contract suite, the live checks,
the integrity run on the isolated Postgres stack, the acceptance rig) keeps
running exactly as before. What is new is ONE registry read from the code,
the evidence each operation OWES, and gates that keep the two reconciled.

**Coverage is not complete, and nothing here claims it is.** The registry's
gap list (`OPERATION_REGISTRY.md`) names every operation that still owes
evidence.

## The pieces

| Piece | File | What it does |
|---|---|---|
| Registry | `scripts/coverage/registry.ts` | Reads 14 kinds of operation from the source: API routes, AI chat tools, MCP tools, screens, UI write actions, database tables, database relationships (foreign keys and soft references), calculations (`shared/` exports), background jobs, settings, integrations, cross-module dependencies, record type × verb, migrations. Gives each the evidence it owes (`requirementsFor`) and finds the tests that supply it. |
| Gap list | `docs/coverage/OPERATION_REGISTRY.md` | Generated (`npm run coverage:registry`). Every operation that is not `covered`, with what it still owes. |
| New-operation gate | `tests/coverage-registry.test.ts` + `tests/coverage/registry-baseline.json` | Runs in `npm test`. Fails on a NEW operation with no accepted coverage requirement, on an operation that LOST evidence it had, and on stale entries. A new operation with no evidence at all is refused unless `tests/coverage/acknowledged-gaps.json` names it with a reason. |
| Changed-operation gate | `scripts/coverage/changed-gate.ts` (CI job `changed-operations`) | On a pull request, fails when the diff edits an operation that has no evidence. |
| Coverage report | `scripts/coverage/report.ts` (CI step "Coverage report", artifact `coverage-report`) | Joins the registry with recorded runs (vitest JSON, integrity `results.json`). Per operation: its tests, last execution, result, commit, evidence lines. Counts passed / failed / flaky / blocked / incomplete / unexecuted / unsupported separately; only `passed` means every owed kind ran and passed. |
| Controlled defects | `tests/coverage/defect-catalog.ts`, `scripts/coverage/defect-injection.ts`, results in `tests/coverage/defect-injection-results.json` and `DEFECT_INJECTION.md` | Applies realistic bugs (and sampled operator mutations) in a scratch copy, runs the tests that must catch them, records caught / survived. A caught defect is the registry's `mutation` evidence. |
| Regression ledger | `scripts/coverage/regression-ledger.ts`, `tests/coverage/regression-ledger.json`, `tests/coverage-ledger.test.ts` | Append-only list of every confirmed defect's regression test (BUG ids, the guards CLAUDE.md names, QA files). Fails when one disappears or stops running. |
| Defect reports | `tests/coverage/defect-reports/` | Structured report per confirmed user-facing failure: exact input, actions, expected, actual, modules, impact, severity, real-browser evidence, regression test. Validated in CI. |
| Nightly revalidation | `.github/workflows/coverage-nightly.yml` | The suite three times (flaky ≠ passed), the defect catalog plus sampled mutations, the report. |

## Evidence kinds

`unit` (in `npx vitest run`) · `isolated-db` (an integrity scenario that runs
on the throwaway Postgres, `.github/workflows/integrity-isolated.yml`) ·
`deployed` (contract suite or live check) · `browser` / `touch` (a real
Chromium check, desktop / phone) · `dom` (jsdom render) · `real-model` (a live
check through the real chat model) · `mcp` · `invariant` (a SQL assertion) ·
`fault` (driven through a failure) · `mutation` (a controlled defect in it was
caught) · `migration-replay`.

A write route owes `isolated-db` as well as `unit`: mocked tests alone are not
evidence that a workflow works (requirement 15). A reference is evidence, not
proof — the report then asks whether that test RAN and PASSED.

## Commands

```bash
npm run coverage:registry                 # regenerate the gap list
npm run coverage:registry -- --update     # accept the live registry as the baseline (after adding tests)
npm run coverage:registry -- --check      # what the CI test checks, as a command
npm run coverage:changed -- --base origin/main
npx vitest run --reporter=json --outputFile=test-results/vitest/run-1.json && npm run coverage:report
npm run coverage:defects -- --sample 20   # catalog + 20 sampled mutations, in a scratch copy
npx tsx scripts/coverage/regression-ledger.ts --update
```

Real Postgres and a real browser, on this machine (never production):

```bash
tests/isolated/up.sh && set -a && . tests/isolated/.run/app.env && set +a
PORT=5199 npm run dev &
npx tsx tests/integrity/run.ts --no-chat --out test-results/integrity-isolated
CHROMIUM_PATH=/usr/bin/google-chrome npx tsx tests/integrity/run.ts --only '^(ui-|browser|sync|resilience|journey)' --no-chat --out test-results/integrity-isolated-browser
npm run coverage:report                   # picks up test-results/integrity*/results.json
```

## The owner's 20 requirements: where each stands

Status as of this commit. "Existing" means it was already in the repository
before this architecture; it is now mapped by the registry.

| # | Requirement | Status |
|---|---|---|
| — | Preserve existing tests | Every existing config, suite and gate is unchanged; 690 local test files / 10,013 tests passed before and after. |
| 1 | Master registry | **Built** — 14 kinds, read from the source. *Gap:* UI actions are client write call sites, not every button; tabs inside a page are not separate screens; an AI tool's implementation lines (its `case` in the executor) are not mapped for the changed-code gate. |
| 2 | Every operation per record type | **Built** — record type × 12 verbs (create, retrieve, edit, delete, restore, transfer, link, unlink, complete, reverse, recur, correct-history); a verb no door offers is `unsupported`. |
| 3 | Test combinations (entry path × owner × filter × input × dates × settings × permissions × state) | **Not built.** Existing: the integrity run's seeded random data, `tests/integrity/scenarios/equivalence.ts`, the workflow matrix. Next: a pairwise generator over the registry's record-type verbs. |
| 4 | Mutation, model-based, state-machine, combinatorial, fault, concurrency, migration, differential, DB-invariant testing | **Mutation: built** (catalog + sampler). Existing: oracle/differential (`tests/integrity/oracle.ts`, `tests/integrity-oracle-properties.test.ts`), concurrency (`scenarios/concurrency.ts`), fault (`scenarios/resilience.ts`), migrations (`scripts/test-migrations.sh`, `db-migrations.yml`), SQL invariants (`tests/sql`). **Not built:** model-based / state-machine generators; DB invariants for 111 of 122 relationships. |
| 5 | Every AI command in many phrasings | **Not built** as a generator. Existing: chat sweeps and live checks. The registry lists which tools lack `real-model` evidence. |
| 6 | Equivalent entry paths → equivalent stored data | Existing: `scenarios/equivalence.ts`, `tests/entry-point-parity.test.ts`. Not yet derived per record-type verb. |
| 7 | Stored record + independent calculation + every screen + connected modules | Existing: the integrity run's action/db/derived/screen evidence. The registry's `dependency` kind lists what is still unverified. |
| 8 | Unrelated data unchanged | Existing in parts (isolation scenarios). **Not built** as a general before/after snapshot diff. |
| 9 | Sequential lifecycle tests | Existing: `scenarios/journey*.ts`. |
| 10 | Controlled failures | Existing: `scenarios/resilience.ts`, `hardening.ts`. The registry's `fault` kind lists integrations without a failure test. |
| 11 | Planted defects must fail tests | **Built** — `npm run coverage:defects`. |
| 12 | Coverage report | **Built** — `npm run coverage:report`. |
| 13 | CI detects new / changed functionality without coverage | **Built** — `tests/coverage-registry.test.ts` (new, lost) and the `changed-operations` job (changed). |
| 14 | Confirmed defects stay as regression tests; regular revalidation | **Built** — the append-only ledger and `coverage-nightly.yml`. |
| 15 | Real Postgres and real browser | Existing: `integrity-isolated.yml`. Write routes now OWE `isolated-db`. |
| 16 | Real-model AI tests repeated, failures recorded | **Not built.** Needs the AI key in the isolated workflow and a repeat count; the report already counts flaky separately. |
| 17 | Production smoke separate from exploratory; synthetic accounts | Existing: the smoke account, gate lock, isolated stack. Unchanged. |
| 18 | A page load / HTTP 200 / toast is not a pass | Existing in the integrity run (INCOMPLETE ≠ PASS); the report counts an operation passed only when every owed evidence kind ran and passed. |
| 19 | Structured defect reports with browser evidence | **Built** — schema and validator; no reports filed yet. |
| 20 | Separate counts; blocked / skipped / flaky never inflate passing | **Built** — the report. |
