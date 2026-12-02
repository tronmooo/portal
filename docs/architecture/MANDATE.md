# The architectural mandate (owner, 2026-12-02)

"Treat this architectural diagnosis as Portol's primary engineering mandate,
not another collection of individual bug reports. Effective immediately,
prioritize architectural stabilization over new feature development. The
objective is to permanently eliminate entire categories of defects rather than
repeatedly patching their symptoms."

This file is the working contract for every session and every autonomous run.
The diagnosis is `DIAGNOSIS.md`; the state of the work is the remediation
register (`remediation-register.json`, rendered as `REMEDIATION_REGISTER.md`).

## Requirements (not negotiable)

1. One authoritative write path per entity and operation.
2. One authoritative definition for every calculated figure.
3. One authoritative source of truth for every record.
4. Explicit, typed relationships between entities.
5. Atomic transactions for operations that touch several related records.
6. Persistent idempotency against duplicate operations.
7. The same behaviour from manual entry, AI Chat, document extraction, MCP and
   the API.
8. Explicit ownership, timezone and account context (passed, never ambient).
9. No silent failures, fabricated values, swallowed database errors or
   unverified success messages.
10. No business-critical information in free-text tags, names or unstructured
    preferences where a typed relational representation is appropriate.

## Order of work

Phases are in `DIAGNOSIS.md` ("The plan") and on every finding in the
register. Within a phase: S1 before S2 before S3; a finding whose
`depends_on` are not at least `fixed` waits.

**New features wait.** A feature request is worked only when the owner asks
for it by name after 2026-12-02, and it is built ON the consolidated path for
its entity (a command service, typed columns), never beside it.

## How a finding is worked

1. **Validate first.** Re-read the finding in the current source. Record it in
   the register (`validation: validated`, with a note) or as `not_a_defect`
   with the reason. `tests/remediation-register.test.ts` refuses a status
   beyond `open` on a finding that was never validated.
2. **Reproduce on the real thing.** Where storage is involved, a failing check
   in `tests/isolated/storage-conformance.ts` or an integrity scenario on the
   isolated stack, run against the old code to see it fail.
3. **Consolidate, migrate, remove.** Move the behaviour to its one home, move
   every entry point onto it, and DELETE what it replaces in the same series
   of changes. An abstraction that coexists with what it was meant to replace
   is not progress: the register keeps such a finding `in_progress` and names
   what remains.
4. **Do not preserve wrong behaviour because it exists.** Preserve the
   intended product behaviour (the owner's stated rules); correct the
   implementations that disagree with it. When two doors disagree and no rule
   says which is right, that is a product question: escalate it.
5. **Small changes.** One entity or one mechanism per change, independently
   verifiable and independently revertible.

## What "done" means

| Status | Evidence required |
|---|---|
| `fixed` | Code changed; automated tests on the commit (they fail on the old code) |
| `verified_isolated` | Shown on the isolated real-Postgres stack on the candidate commit: the stored rows and the dependent figures, through every door the entity has |
| `verified_production` | The production smoke check after deploy confirms it |
| `closed` | `verified_production` and the implementation it replaced is deleted |

For each entity, equivalence is demonstrated, not assumed: create, update,
delete and every other operation through the screen/API, AI Chat, document
extraction and MCP produce equivalent stored rows and consistent downstream
figures (completing a habit agrees on the dashboard, the habit manager, the
tracker history and the AI's context; un-completing reverses each). The
checks include concurrency, retries, interrupted operations, isolation
between profiles and accounts, cascading deletion, timezone boundaries and
failed writes. A unit test passing closes nothing.

## Data migrations (Phase 2)

Through the migration pipeline only (`docs/autonomy/MIGRATIONS.md`). Every
migration that moves business data out of JSON, tags or preferences:

1. is additive first (new columns/tables; old data untouched);
2. back-fills by a re-runnable statement, and a **reconciliation query** proves
   old and new agree row for row before any reader switches (the query and its
   result are recorded in the register);
3. dual-reads are never left in place: readers switch in one change, writers
   in the next, and the old representation is dropped by a later, owner-approved
   migration only after production reconciliation is clean;
4. has a written recovery path (`docs/ROLLBACK.md`) before it is applied.

A reconciliation that does not come out clean is an unsafe migration
condition: stop and escalate.

## Escalate to the owner

- A product decision the rules do not settle (two doors disagree and neither
  is stated as right; a default that would change what users see).
- An unsafe migration condition (reconciliation mismatch, rows that cannot be
  mapped, a destructive step).

Routine implementation choices are not escalated.

## Reporting

After each change: update the register (status, change, evidence), regenerate
`REMEDIATION_REGISTER.md`, and update the Project Status dashboard
(`docs/autonomy/DASHBOARD.md`: the queue, the memory log and the
architecture table). Remove a rule from `CLAUDE.md` when a constraint, a type,
a command service or an automated check now holds it; say which in the commit.
