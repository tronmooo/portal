# Autonomous development runbook

Portol is developed and verified by a scheduled Claude Code cloud task
("Portol autonomous development"), which fires once an hour in a fresh session.
This file is the instruction set every run follows; change the system by
changing this file. The Project Status dashboard
(https://claude.ai/artifact/Gm99T17GBz9fK9T4jz8LD6) is the control panel; its
shared store holds the controls, lock, queue, verification ledger and run log.
**`DASHBOARD.md` is the contract between the two**: what every button makes a
run do, and which run step keeps every section of the page true. A run follows
this file and that one together. Where the scheduled task's own prompt differs from
these two files (it is older and cannot be edited in place), these files win:
for example SQL goes through the migration pipeline, never to the owner as a
blocked request, and every run updates the dashboard before it releases the
lock.
This directory is the durable development memory. **This repository is public:
nothing private goes in it** (CLAUDE.md, "Data and credentials").

## Layers

| Layer | Cadence | What | Where |
|---|---|---|---|
| Production monitor | every 15 min | ~6 read-only requests: home, version, signed-out refusal, smoke sign-in, two signed-in reads, schema probe hourly. Two failures a minute apart open the "Production monitor alert" issue. | `.github/workflows/monitor.yml`, `scripts/monitor/probe.ts` |
| Deploy watchdog, Live E2E, nightly integrity | per push / nightly | existing gates | `deploy-verify.yml`, `live-e2e.yml`, `integrity.yml` |
| Development run | hourly | the cycle below | this file |
| Deep integrity audit | every `audit_every_hours` (6) | the audit below | this file |

## Where things live

| What | Where |
|---|---|
| Controls (mode, continuous testing, budgets) | store `data/team/control` doc `state` |
| Execution lock | store `data/team/control` doc `lock` |
| Commands pressed on the dashboard | store `data/team/commands` |
| Work requests (filed by people or by runs) | store `data/team/requests` |
| Verification ledger (what is verified, how, when) | store `data/team/verifications` |
| Run log and spending | store `data/team/runs` |
| Completed work (never redo) | `docs/autonomy/LEDGER.md` |
| Confirmed problems not yet fixed | `docs/autonomy/OPEN_ISSUES.md` |
| Generated user workflows and their last result | `docs/autonomy/WORKFLOWS.md` |
| Screenshots and reports from runs | `docs/autonomy/evidence/<yyyy-mm-dd>/` (smoke-account data only) |
| Rollback | `docs/ROLLBACK.md` |
| Database migrations (how SQL reaches production) | `docs/autonomy/MIGRATIONS.md`, `.github/workflows/db-migrations.yml` |
| Merging finished work (no session or owner needed) | `.github/workflows/auto-merge.yml`, `scripts/autonomy/auto-merge.mjs` |

## One run, in order

1. **Controls.** Read `state`. Paused: apply only Pause/Resume commands, log
   `skipped (paused)`, stop.
2. **Lock.** Read `lock`. Held and `expires_at` in the future: log
   `skipped (locked)`, stop. Else write `{holder: <session>, acquired_at,
   expires_at: now + budget_minutes_per_run}` pinned with `if_version`; a
   conflict means another run won: stop. Then write this run's `runs` row at
   once (`kind: running`, DASHBOARD.md section 2), and close any older row
   still `running` whose lock has expired as `abandoned`.
3. **Budget.** Count today's (UTC) rows in `runs` with kind `work` or `audit`.
   At `budget_work_runs_per_day`: log `skipped (daily budget)`, release, stop.
   A run that is cut off by a usage limit logs `skipped (usage limit)`; after
   two such runs in a day the run sets `state.budget_work_runs_per_day` to the
   number already done that day and says so in the run row.
4. **Commands**, oldest first, exactly as DASHBOARD.md section 1 says:
   `start`/`resume` → running; `pause` → paused (log, release, stop);
   `continuous_on`/`off`; `full_audit` and `fix_all_confirmed` become this
   run's work; anything else is `refused`. Close each with a result.
5. **Discover.** Always, cheaply: open GitHub issues titled "Production
   monitor alert", "Production is not serving main" or opened by the integrity
   workflows; failed checks on `main`; Vercel runtime errors since the last run
   (connector, if present); `claude/auto-*` PRs that `auto-merge.yml` merged
   since the last run row (verify `/api/version` and the gates for each, and
   record it). Each new finding becomes a request (step 6 order)
   unless `OPEN_ISSUES.md` or a request already holds it.
6. **Pick one item**, in this order (owner, 2026-11-30; the architectural
   mandate was put second on 2026-12-02: "prioritize architectural
   stabilization over new feature development"):
   1. critical production issues (site down, a gate red on `main`, an alert issue)
   2. **the architectural remediation** (`docs/architecture/MANDATE.md`): the
      next finding in `docs/architecture/remediation-register.json` by phase,
      then severity, whose dependencies are at least `fixed`. Validate it in
      source first; record status, change and evidence in the register and
      regenerate `REMEDIATION_REGISTER.md` in the same change. A bug report
      that is an instance of an open finding is worked AS that finding (fix
      the category at its one home), not as its own patch. Levels 6-7 below
      wait while any Phase 0-2 finding is open, unless the owner named the
      feature after 2026-12-02.
   2a. data integrity (wrong, lost, duplicated or orphaned records; wrong totals)
   3. security (access across accounts, advisors, secrets)
   4. synchronization (stale screens, caches, AI chat out of date)
   5. performance (slow answers, timeouts, request storms)
   6. incomplete features (the feature table's partial / untested rows)
   7. usability improvements
   Within a level: P0 before P1, older before newer. Skip anything in
   `LEDGER.md` unless a new failure re-opens it, and anything whose `attempts`
   reached `max_attempts_per_item`. An audit due (`continuous_testing` on and
   `last_audit_at` older than `audit_every_hours`, or a `full_audit` command)
   comes before levels 6–7. Nothing to do: log `idle`, release, stop.
7. **Coordinate.** List open PRs (`gh api repos/tronmooo/portal/pulls?state=open`)
   and their files. Never edit a file an open PR changes; take the next item.
8. **Develop** (stage 1, below).
9. **Verify** (stage 2, below). Release only on an APPROVE verdict.
10. **Release** under the standing rule (a migration first: see
    `docs/autonomy/MIGRATIONS.md`, "Release order with app code"; confirm it
    in production's ledger before recording it): push the `claude/auto-*`
    branch and open its PR (not draft). **The merge is done by GitHub Actions,
    not by the run**: `.github/workflows/auto-merge.yml`
    (`scripts/autonomy/auto-merge.mjs`) squash-merges a `claude/auto-*` PR from
    this repository as soon as every check on its head commit has completed and
    passed, nothing is pending or conflicted, and it is not draft or labelled
    `hold` (a check that fails on its first attempt has its failed jobs re-run
    once by the workflow; a second failure stays red); it then starts CI, `Production serves main` (which chains the
    monitor and Live E2E) and, for SQL, `Database migrations` on `main`. A run
    may also try `gh api -X PUT repos/tronmooo/portal/pulls/N/merge -f
    merge_method=squash` once checks are green; if its session refuses that
    call, it does nothing more about the merge. **Never ask the owner to merge**
    (owner, 2026-11-30: "stop asking me to do anything"): a red check is the
    run's to fix (push a fix, or `PUT pulls/N/update-branch` to re-run CI); a PR
    it cannot get green is recorded as blocked with the failing check, not
    handed over. Then wait for the merge (poll the PR for up to the run's
    budget), `curl -s https://portol.me/api/version` must report the merge
    commit, then `Production serves main` and `Live E2E (deployed app)` green.
    A PR merged after the run ended is verified by the next run (step 5).
11. **Watch and roll back.** Re-run `node scripts/monitor/probe.ts` against
    production. A red gate, a failed probe, or a jump in runtime errors on the
    new build not explained within minutes: roll back per `docs/ROLLBACK.md`
    (promote the previous deployment, then revert on `main`), record why.
12. **Record** (below) and **update the dashboard** (DASHBOARD.md sections
    2–4: run row, monitor status, next run time, requests, verifications,
    and the snapshot when a table changed or a release happened), check it
    (section 6), then release the lock. An idle or skipped run still writes
    section 2.

## Stage 1: develop

On branch `claude/auto-<yyyymmdd>-<slug>` from current `main`:
- Reproduce first: a failing test, a failing integrity scenario or a live check
  that shows the defect. No reproduction, no fix: record what was tried.
- Find the root cause (CLAUDE.md names the module that owns each rule). Fix it
  there, not at one screen.
- Add the regression test; confirm it fails with the fix stashed.
- Write a **claim**: what changed, what behavior is now true, which screens,
  records and calculations depend on it, and the evidence for each.

## Stage 2: verify (independent, adversarial)

A separate subagent with a fresh context does this. It is given the diff, the
claim and this section, and NOT the developer's reasoning. Its brief: **try to
prove the claim wrong and find what else the change broke.** It must:
- Re-run the regression test and the touched suites itself; never accept the
  developer's output.
- Exercise the behavior for real: a browser (Playwright, desktop 1280 px and
  phone 390 px with touch, per T2) on the isolated stack or the deployed app as
  the smoke account; read the stored row straight from the database with the
  account's own token; recompute every dependent figure independently (the
  integrity oracle, `tests/integrity/oracle.ts`, or arithmetic by hand); open
  every dependent screen without a reload and after one.
- Look for consequences: run the integrity scenarios of every data type the
  diff touches (`docs/INTEGRITY_MAP.md`), a reload, a second device (a second
  browser context), a profile switch, cancel and undo paths, and the AI chat
  asked about the changed records.
- Answer `APPROVE` or `REJECT` with evidence for each point. A point it could
  not check is `not verified`, never approved. REJECT sends the item back to
  stage 1 (one more attempt counts against `max_attempts_per_item`).

Passing unit tests or existing code never makes a feature verified (owner,
2026-11-27 and 2026-11-30).

## Deep integrity audit (every 6 hours)

Within the run's time budget, and without overloading Supabase (the smoke
account is limited to 60 writes/min; take the gate lock, CLAUDE.md "After you
push"; read-only SQL capped at 10 short queries an audit, each with
`statement_timeout` 5 s, and never against real users' row contents, counts
only):
1. **Generate new workflows.** Write at least five realistic user workflows not
   yet in `WORKFLOWS.md`, mixing domains (Chat, Executive, Finance, Calendar,
   Assets, Liabilities, Tasks, Habits, Trackers, Documents, Artifacts, Notes,
   Journal, AI modes) and actions: create, edit, delete, restore, cancel,
   navigate, search, refresh, switch profile, switch device. Prefer the gaps in
   `docs/INTEGRITY_MAP.md` and the dashboard's coverage section.
2. **Run them** as the smoke account in a real browser, desktop and phone, with
   database assertions and independent calculations. Add the ones worth
   keeping as integrity scenarios (`tests/integrity/scenarios/`).
3. **AI chat freshness, every audit:** edit a record on its screen, then ask
   chat about it; delete one, then ask again; restore it, then ask again. Chat
   must quote the current values and never a deleted record.
4. **Detectors:** wrong redirects, buttons that do nothing, wrong totals,
   stale caches, duplicate rows, missing data, unneeded reloads, misleading AI
   replies, phone layout problems (overflow, hidden controls, sideways scroll),
   one fact shown differently on two pages.
5. **Run** `npm run integrity` (or the shards relevant to what changed since
   the last audit) and the read-only integrity counts (orphans, duplicates,
   RLS) the dashboard uses.
Each confirmed problem goes to `OPEN_ISSUES.md` with how it was observed and
becomes a request at its priority level. Set `state.last_audit_at`.

## Recording

- `LEDGER.md`: date, item, commit, tests run, verifier verdict.
- `WORKFLOWS.md`: each workflow run, with its last result and date.
- Store `verifications`: one row per feature checked — `{feature, area,
  status: verified|failed|partial|assumed, method: [browser, db, oracle,
  screens, chat], evidence, verified_sha, verified_at, run}`. `verified` only
  when the verifier checked behavior, not code. A row older than the deploy it
  names reads as outdated on the dashboard.
- Store `runs`: `{started_at, finished_at, kind, outcome, summary, commits,
  deploy_sha, tests, verdict, minutes}`. Tests are what ran, with counts.
- Screenshots: `docs/autonomy/evidence/<date>/<slug>.png`, smoke account only;
  linked from the verification row.
- Update the request or command with status and result.
- Snapshot tables (features, sync, queue, memory, evidence, scenarios,
  dependencies): edit `docs/autonomy/dashboard/curated.json`, rebuild and
  upload (DASHBOARD.md section 4).

## Guardrails (from the owner, verbatim)

> Never fabricate test results, bypass mandatory release gates, modify real
> customer data during testing, or expose private information. Require approval
> for destructive database operations and other irreversible high-risk changes.
> Enforce execution budgets and prevent uncontrolled retry loops.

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
- Tests write only as the smoke account or on the isolated stack.
- No customer data, emails, keys or tokens in commits, issues, logs, run rows
  or the dashboard: counts and ids only.
- Budgets: `budget_work_runs_per_day` (12), one run at a time (the lock),
  `budget_minutes_per_run` (60), `max_attempts_per_item` (3), then `blocked`.
