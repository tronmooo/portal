# Project Status dashboard ↔ hourly run: the contract

The Project Status dashboard (https://claude.ai/artifact/Gm99T17GBz9fK9T4jz8LD6)
and the hourly "Portol autonomous development" run are one system. The
dashboard is where the owner steers and reads; the run is what acts. This file
is the contract between them: **every control on the page has an action in the
run, and every section of the page has a writer that keeps it true.** If you
add a button or a section, add its row here and the step in `README.md` that
serves it, in the same change.

The run reads and writes the dashboard's shared store with the `ArtifactData`
tool (`url` = the dashboard). Every write to an existing document is pinned
with `if_version` from the read just before it. A refused write is reported,
never retried in a loop. Nothing private goes in the store (counts and ids
only), because everyone the dashboard is shared with can read it, and nothing
private goes in this repository, because it is public.

## 1. Controls: what each button does, and what the run does about it

Pressing a button does two things at once on the page: it adds a row to
`data/team/commands` (`{action, status: "queued", created_at, result: ""}`)
and, for the switches, patches `data/team/control/state` immediately. So the
state the run reads is already the owner's choice; the run's job is to act on
it and close the command.

| Button on the page | Command `action` | State already patched by the page | What the next run does | Closes the command with |
|---|---|---|---|---|
| Start Autonomous Development | `start` | `mode: running` | Runs normally from this run on. | `done`, "running from run <id>" |
| Pause | `pause` | `mode: paused` | Applies the rest of the queued commands that only change state, logs `skipped (paused)`, releases the lock, stops. Nothing else runs until Resume. | `done`, "paused at run <id>" |
| Resume | `resume` | `mode: running` | Same as Start. | `done` |
| Continuous Testing (on) | `continuous_on` | `continuous_testing: true` | Audits come due every `audit_every_hours` again. | `done` |
| Continuous Testing (off) | `continuous_off` | `continuous_testing: false` | No scheduled audits; a Run Full Audit press still runs one. | `done` |
| Run Full Audit | `full_audit` | — | This run's work is the deep audit (README, "Deep integrity audit"), before any level 6–7 item. | `done` with the audit's counts, or `failed` with why |
| Fix All Confirmed Bugs | `fix_all_confirmed` | — | Works confirmed items (open requests of type bug, then `OPEN_ISSUES.md`) one per run, in priority order, until none is left or the daily budget stops it. The command stays `in progress` with "N left" in `result` until the last one is done or blocked. | `done`, "fixed N, blocked M" |
| File work request (form, quick shortcuts, every "Ask Claude" button) | — (a row in `data/team/requests`) | — | Picked like any item at its priority (README step 6). On pick: `status: "in progress"`, `attempts + 1`, `started_by: <run id>`. On finish: `done` with the commit and what was verified, or `blocked` with the reason (and the exact SQL or step the owner must take). | — |

Rules for commands:
- Oldest first. A command whose `action` is not in this table is closed
  `refused` with "unknown action", never guessed at.
- A command is closed in the run that acts on it, with a `result` a person can
  read and, where there is one, a link (commit, run, PR).
- If the page's state patch failed (the state does not match a queued
  `start`/`pause`/`resume`/`continuous_*`), the run applies the patch itself
  (pinned), then acts.
- A paused run still closes `pause`, `resume`, `start` and `continuous_*`
  commands. `full_audit` and `fix_all_confirmed` wait for Resume.

## 2. What every run writes, even an idle one

These keep the "Autonomous development" section's tiles honest. They are cheap
(a few store writes) and an idle run still does all of them.

| Tile / table on the page | Store field it reads | The run writes |
|---|---|---|
| Mode, Continuous testing | `state.mode`, `state.continuous_testing` | Only through commands (section 1). |
| Lock: Held / Free | `lock.holder`, `lock.expires_at` | Taken at step 2 (pinned), **released at the end of every run, even a failed one** (`holder: ""`, `expires_at` = now). |
| Last run, its kind and outcome | newest row of `data/team/runs` | A row **as soon as the lock is taken**: `{started_at, kind: "running", outcome: "running"}` with id `run-<yyyymmddTHHMMZ>`, then the same row updated at the end. A row still `running` after its lock expired means that run died: the next run sets it `kind: "abandoned"`, `outcome: "no record written; lock expired"`. |
| Budget used today, minutes today | today's `runs` rows: `kind`, `minutes` | `minutes` on every row (whole minutes from start to finish). |
| Production monitor: Healthy / Alert | `state.monitor_status = {ok, at, failed: []}` | Copied from the newest completed run of the "Production monitor" workflow (`gh api repos/tronmooo/portal/actions/workflows/monitor.yml/runs?per_page=1`): `ok` = conclusion success, `at` = its `updated_at`, `failed` = names of failed steps (or the open "Production monitor alert" issue's title). When that workflow has no run in the last hour (GitHub's scheduler is late or silent here: 0 runs in the five hours after it reached main on 2026-11-30), the run probes production itself with `node --experimental-strip-types scripts/monitor/probe.ts` (read-only, ~6 requests) and writes `{ok, at: now, failed: [names of failed checks], source: "run probe"}`. |
| "First run due …" | `state.next_run_at` | The next :07 past the hour after this run. |
| Spending note | `state.spending_note` | Changed only when a budget changes (README step 3). |
| Commands list | `data/team/commands` | Section 1. |
| Filed requests | `data/team/requests` | Section 1; new findings from discovery and audits are added here too, with `source: <run id>` and `type` bug/security/sync/performance/coverage. |
| Run log | `data/team/runs` | Finished row: `{started_at, finished_at, kind: idle|skipped|work|audit|abandoned, outcome, summary, commits: [sha7], deploy_sha, tests, verdict: APPROVE|REJECT|"", minutes}`. `tests` lists what ran with counts, and "not run" for what did not. |

## 3. Every section of the page, and who keeps it true

"Live" sections are queries the page runs on the viewer's own connectors each
time it is opened; the run never writes their numbers. It **uses the same
queries** so that what the run reports and what the page shows cannot
disagree: read the dataset (`ArtifactData get`, collection `datasets`, doc
`<id>`) and run its `source.args` with the same tool. Read-only queries only;
never store their rows.

"Snapshot" sections come from one JSON file uploaded to the dashboard. The run
rebuilds it (section 4) whenever a table below changed in the run.

"Store" sections are the store collections of section 2.

| # | Section on the page | Datasets | Kind | Writer, and what the run must do |
|---|---|---|---|---|
| — | Header: open problems and app score | `s_queue`, `error_summary`, `s_ci`, `s_features`, `prod_deploy`, `main_head`, `sb_project`, `db_integrity`, `sb_security`, `db_health`, `release_gates`, `control` doc `progress` (review counts only) | Live + snapshot | Open problems = queue rows + production error groups active in 24 h + failing checks on `main`, so keeping `s_queue` complete keeps it true. The app score (owner, 2026-11-30: "not based on the past, based on what it is right now") is computed by the page on every load (`window.PS.score`): features 30 % (verified 1, tested .85, partial .5, implemented .3, untested .2, broken 0), production now 20 %, data-integrity checks 15 %, open problems 15 %, security advisors and RLS 10 %, release gates 10 %; a part whose data did not load is left out and marked. The run keeps its inputs current: `s_features` statuses from evidence and `s_queue` complete after every audit. No stored score. |
| 1 | Live application status | `vercel_deploys`, `prod_deploy`, `main_head`, `sb_project` | Live | None to write. After a release, the run checks the same deployment the page will show (`/api/version` sha = the newest READY production deploy). |
| 2 | Application integrity | `db_health`, `db_integrity`, `db_migration_objects`, `sb_migrations` | Live | During an audit the run runs `db_integrity`'s and `db_migration_objects`' own SQL and records the counts in its run row; a non-zero orphan/duplicate/RLS count becomes a request (and an `OPEN_ISSUES.md` line). |
| 2 | Application integrity → Architectural integrity | `s_arch` | Snapshot | Derived on every rebuild: per concept, the violation count and guard come from the CI ratchet's baseline (`tests/fixtures/single-implementation-baseline.json`, status `enforced` at 0, `ratcheting` above 0); a concept the baseline does not cover yet is `unguarded` with the audit's count. `curated.json` `architecture` rows carry only the work in flight and the next step; a run that fixes violations lowers the baseline in the same change, so the page follows. |
| 3 | Intelligent bug detection | `vercel_errors`, `error_summary`, `bug_categories` | Live | Discovery (README step 5) reads `vercel_errors`' same call for "since the last run"; a new error group becomes a request. |
| 4 | Feature verification (top table) | `verifications` | Store | One row per behavior the **verifier** checked: `{feature, area, status: verified|failed|partial|assumed, method: [...], evidence, verified_sha, verified_at, run}`. A row is shown "outdated" once production moves past `verified_at`; an audit re-verifies outdated rows for the features its workflows touched. |
| 4 | Feature verification (inventory) | `s_features` (counted by `feature_counts`) | Snapshot | After a verified change or an audit, set the feature's `status` from evidence (the status rule is in the table's meta) and its `evidence` / `open_issue`. Never raise a status because code exists. |
| 5 | Autonomous testing | `s_scenarios` | Snapshot | After `npm run integrity` (or a shard), update each scenario row that ran: `result`, the check counts, `seconds`; add rows for scenarios added to `tests/integrity/scenarios/`. Update the table's meta with the run's date, build and target. |
| 6 | Cross-feature intelligence | `s_deps`, `s_sync` (with live `db_activity` beside it in `sync_view`) | Snapshot | `s_deps` follows `docs/INTEGRITY_MAP.md` (Dependency map) when a change adds a dependent. `s_sync` per domain: status and `last_verified` from the verifier's evidence (chat freshness check in every audit). |
| 7 | Development queue | `s_queue` | Snapshot | The ranked list of what is not done: every open request and every `OPEN_ISSUES.md` line, one row each, in README step-6 order. A finished item leaves the queue in the same run. |
| 8 | Autonomous development | `control`, `commands`, `runs`, `requests` | Store | Sections 1–2. |
| 9 | Release management (gates) | `release_gates` (calc over `vercel_deploys`, `s_ci`, `db_migration_objects`, `sb_project`) | Live + snapshot | Its CI column is the snapshot's `s_ci`, so **a run that released rebuilds the snapshot after the gates finish** (section 4); otherwise the page shows the previous commit's checks beside the new deploy. |
| 9 | Release management (PRs, CI) | `s_prs`, `s_ci` | Snapshot | Derived from GitHub by the snapshot builder on every rebuild. |
| 10 | Persistent memory | `s_memory` | Snapshot | One row per notable event of the run, newest first: `{date, kind, title, detail, ref}` with `kind` one of Deployment, Bug found, Decision, Fix, Failed attempt, Incident, Regression test, Test run, Open question. Mirrors what goes in `LEDGER.md`. Keep the newest 40. |
| 11 | Testing evidence | `s_evidence` | Snapshot | One row per defect found or fixed: expected versus actual, `result` ("fixed <date>, pass on production", "open", "fail"), `source` (scenario · module). |
| 12 | Coverage gaps | `s_cov_domains`, `s_cov_screens`, `s_untested` | Snapshot | Derived from `docs/WORKFLOW_MATRIX.md` on every rebuild. A run that adds tests regenerates the matrix first (`npx tsx scripts/gen-workflow-matrix.ts`). |

## 4. Rebuilding the snapshot (the 12 `s_*` datasets)

The hand-kept tables live in `docs/autonomy/dashboard/curated.json` (features,
sync, queue, memory_log, evidence, scenarios, dependencies; github_ci and prs
there are only a fallback). Runs edit that file in the same branch as their
change, so the dashboard's history is in git.

When any snapshot table changed in a run, after every release (the gates read
`s_ci`), and at least once every 24 hours (the datasets go stale after 24 h),
the run:

1. Edits `docs/autonomy/dashboard/curated.json` (only rows it has evidence
   for; never an email, name or token).
2. `npx tsx scripts/autonomy/dashboard-snapshot.ts --out /tmp/snapshot.json`
   — adds coverage from `docs/WORKFLOW_MATRIX.md` and CI/PRs from GitHub, and
   **fails** if a row's columns or values don't match what the page reads
   (`tests/autonomy-dashboard-snapshot.test.ts` holds the same check).
3. Uploads it to the dashboard: Artifact tool, `action: publish`,
   `url` = the dashboard, `file_path` = the file, `asset: true`. The result
   gives a `/_blob/<id>` url.
4. One `ArtifactData batch` of 13 `update`s, one per dataset `s_features`,
   `s_sync`, `s_queue`, `s_memory`, `s_ci`, `s_prs`, `s_evidence`,
   `s_scenarios`, `s_deps`, `s_cov_domains`, `s_cov_screens`, `s_untested`, `s_arch`:
   `{source: {url: "<new /_blob url>"}, updated: {at: <now>, by: "hourly run <id>"}}`,
   each pinned with the version it was read at. Use `update`, never `set`: a
   set drops fields the page owns.
5. Commits `curated.json` with the change (it ships with the run's release;
   a snapshot-only change goes to `main` like any other verified change).
6. Notes "snapshot rebuilt (<blob id>)" in the run row.

If the upload or the batch is refused, the run says so in its row and leaves
the previous snapshot in place. It never deletes an older asset.

## 5. What the dashboard never does

- It never pushes code, applies SQL or changes production. Only the run does.
- Its buttons take effect at the next run (about :07 past the hour), not at
  once. Pause is the exception for the state tile, which changes on the press.

## 6. Checking the contract

At the end of every run, before releasing the lock, the run checks its own
writes: the run row is finished (not `running`), every command it acted on is
closed, every request it touched has a status and result, `state.monitor_status.at`
is from this hour, and (when rebuilt) all 12 `s_*` datasets name the same
`/_blob` url. A miss is fixed then, or named in the run row's `outcome`.
