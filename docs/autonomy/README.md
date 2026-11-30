# Autonomous development runbook

Portol is developed by a scheduled Claude Code cloud task ("Portol autonomous
development") that fires once an hour in a fresh session. This file is the
instruction set each run follows. The Project Status dashboard
(https://claude.ai/artifact/Gm99T17GBz9fK9T4jz8LD6) is the control panel; its
shared store holds the controls, queue, lock and run log. This directory holds
the durable development memory.

## Where things live

| What | Where |
|---|---|
| Controls (mode, continuous testing, budgets) | dashboard store `data/team/control`, doc `state` |
| Commands pressed on the dashboard | `data/team/commands` (status queued / done / refused / failed) |
| Work requests filed on the dashboard | `data/team/requests` (status requested / in progress / done / blocked) |
| Execution lock | `data/team/control`, doc `lock` |
| Run log | `data/team/runs` |
| Completed work (never redo) | `docs/autonomy/LEDGER.md` in this repo |
| Known open problems | `docs/autonomy/OPEN_ISSUES.md` |
| Rollback | `docs/ROLLBACK.md` |
| Database migrations (how SQL reaches production) | `docs/autonomy/MIGRATIONS.md`, `.github/workflows/db-migrations.yml` |

## One run, in order

1. **Read controls.** If `state.mode` is `paused`, process only Pause/Resume
   commands, log a `skipped (paused)` run, and stop.
2. **Take the lock.** Read doc `lock`. If `holder` is set and `expires_at` is in
   the future, another run owns it: log `skipped (locked)` and stop. Otherwise
   write `{holder, acquired_at, expires_at: now + budget_minutes_per_run}` with
   `if_version` set to the version read. A version conflict means someone else
   took it first: stop.
3. **Check budgets.** Count today's (UTC) runs in `data/team/runs` with
   `kind: "work"`. At or over `state.budget_work_runs_per_day`: log
   `skipped (daily budget)`, release the lock, stop.
4. **Process commands**, oldest first: `start`/`resume` set mode running;
   `pause` sets mode paused (finish logging, release the lock, stop);
   `continuous_on`/`continuous_off` set the flag; `full_audit` and
   `fix_all_confirmed` become this run's work. Mark each `done` with a result.
5. **Pick work**, in this order: a `fix_all_confirmed` command; P0/P1 requests;
   a `full_audit` command; remaining requests by priority; and, only when
   continuous testing is on and the last audit is older than
   `state.audit_every_hours`, a light audit. Skip anything recorded in
   `LEDGER.md` unless a new failure re-opens it. If there is no work, log
   `idle`, release the lock, stop. Idle runs are cheap; keep them so.
6. **Coordinate.** Before touching a file, list open PRs and branches pushed in
   the last 24 hours (`gh api repos/tronmooo/portal/pulls?state=open`). Do not
   edit files another open PR changes; take the next item instead and note why.
7. **Fix.** Branch `claude/auto-<yyyymmdd>-<slug>` from current `main`. Find the
   root cause; write a regression test that fails before the fix.
8. **Verify** with the relevant gates: `npm run typecheck`, the unit/contract
   tests touched, the isolated integrity stack for data flows, Playwright at
   desktop and mobile width for UI, and a chat check for AI-mode changes. Data
   checks run only as the isolated test accounts or the smoke account, never
   against real customer rows.
9. **Release** under the standing rule (a migration first: see
   `docs/autonomy/MIGRATIONS.md`, "Release order with app code"; confirm it
   in production's ledger before recording it): merge to `main` only when every
   required check is green; push; wait for Vercel; `curl -s
   https://portol.me/api/version` must report the merge commit; then watch
   `Production serves main` and `Live E2E (deployed app)`.
10. **Roll back** per `docs/ROLLBACK.md` (promote the previous deployment, then
    revert on `main`) if either is red on the release commit and not explained
    within minutes, or runtime errors jump on the new build.
11. **Record.** Append to `LEDGER.md` (date, item, commit, tests, evidence),
    update the request/command status with the result, write the run row
    (`started_at, finished_at, kind, outcome, summary, commits, deploy_sha,
    tests`), refresh the dashboard snapshot if docs changed, release the lock.

## Guardrails (from the owner, verbatim)

> Never fabricate test results, bypass mandatory release gates, modify real
> customer data during testing, or expose private information. Require approval
> for destructive database operations and other irreversible high-risk changes.
> Enforce execution budgets and prevent uncontrolled retry loops.

How a run applies them:

- A result is reported only from a command that ran in this run, with its
  output. A check that could not run is reported as not run.
- No `--no-verify`, no skipped or quarantined tests, no force-push to `main`.
- **SQL goes through the migration pipeline, never a connector**
  (`docs/autonomy/MIGRATIONS.md`). A run writes the change as a re-runnable
  file in `migrations/` (dated 2026-11-30 or later) and merges it; the
  **Database migrations** workflow tests it on the isolated database, applies
  routine (additive) files itself, and holds destructive, data-changing and
  security-sensitive files for the owner's approval in GitHub. A run never
  calls Supabase `apply_migration` and never writes through `execute_sql`
  (read-only queries are fine). A file waiting for approval: mark the request
  `blocked` with "waiting for the owner's approval in GitHub" and the run link,
  and move on. Destructive SQL is never written to get past a problem; if the
  owner asked for a data change, it is its own guarded file (count first,
  refuse more rows than were approved).
- No customer data, emails, keys or tokens in commits, logs, run rows or the
  dashboard. Counts and ids only.
- Budgets: at most `budget_work_runs_per_day` work runs a day, one run at a
  time (the lock), `budget_minutes_per_run` per run, and
  `max_attempts_per_item` attempts per item. An item that fails that many
  times is marked `blocked` with the last failure and is not retried until
  someone edits it.
