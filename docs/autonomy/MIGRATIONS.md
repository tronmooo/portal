# Database migrations: the pipeline

Owner, 2026-11-30: "Permanently resolve the Supabase migration approval
bottleneck … I want to configure this once, rather than manually approve every
routine database migration." Supabase connector confirmations time out in cloud
sessions and never reach the owner, so SQL no longer goes through a connector.
It goes through a file in `migrations/`, a merge to `main`, and the GitHub
Actions workflow **Database migrations** (`.github/workflows/db-migrations.yml`).

## What happens to a migration

1. **Write it** as `migrations/<YYYYMMDD or YYYYMMDDHHMMSS>_<name>.sql`, dated
   2026-11-30 or later (`PIPELINE_CUTOFF_VERSION`). Older files are the
   hand-applied history and are never run by the pipeline.
2. **It must be re-runnable**: `create … if not exists`, `create or replace`,
   `drop … if exists` followed by the matching `create`, a guarded `update`.
   The isolated stack applies every pipeline file on top of `schema.sql` and
   then applies each one a second time; a file that fails either time stops CI.
3. **No `begin`/`commit`**: the runner wraps each file in one transaction.
4. **Pull request / working branch**: `verify` runs the safety rules, brings up
   the isolated stack (`tests/isolated/up.sh`, which applies the pipeline
   migrations), starts the app from that commit and checks that the schema it
   expects is there. `Integrity (isolated database)` runs every scenario on the
   same stack, so app code is tested WITH its migration before it merges.
5. **Merge to `main`**: `plan` reads production's ledger
   (`supabase_migrations.schema_migrations`, the one the Supabase dashboard and
   Project Status read) and `apply-routine` applies the pending routine files in
   order. A file that needs approval stops the routine lane there (order is
   kept) and opens the issue **Database migrations need attention**; GitHub also
   notifies the reviewer of `production-db-approval`. After **Approve and
   deploy**, `apply-approved` applies the rest in order.
6. **Production check**: the ledger lists every file, the deployed app's
   `GET /api/diagnostics/schema` reports nothing missing
   (`tests/live-schema-drift-check.ts`), `tests/isolated/schema.sql` is
   refreshed from production and committed to `main`, and the attention issue
   is closed or updated.

Each file runs in ONE transaction: an advisory lock, the security findings
(`scripts/db/security-findings.ts`) read before, the file, the findings read
after, the ledger row. Any error, or a NEW finding the file does not name in a
`-- pipeline-allow: <key>` line, rolls the whole file back.

## Lanes (scripts/db/migration-safety.ts, guard tests/db-migration-safety.test.ts)

| Lane | What | Examples |
|---|---|---|
| routine — applied on merge | additive and reversible | a new table WITH row-level security and own-row policies; a nullable column; an index; a constraint; an invoker function or trigger; a check-only `do` block; `revoke` |
| approval — waits for the owner in GitHub | destructive, changes existing rows, irreversible or security-sensitive | `drop`, `truncate`, `delete`, `update`/`insert` into existing tables, a `do` block that writes or runs `execute`, column type change, rename, `security definer`, `grant` to a client role, a policy on an existing table, a `using (true)` policy, a view without `security_invoker`, anything in `auth`/`storage`/`cron`/…, extensions, roles, anything unrecognised |
| refused — never applied, CI fails | unsafe for the pipeline | a new public table without `enable row level security`, `concurrently`/`vacuum`, its own `begin`/`commit`, `set role`, `security definer` without `set search_path`, an empty file |

The classifier fails closed: what it does not recognise needs approval.
`-- pipeline-allow: <finding key>` (e.g. `public_bucket:tutorial-studio`) lets a
file introduce a finding on purpose; it always sends the file to the approval
lane, where the owner reads the reason.

## Release order with app code

Vercel deploys `main` at once; the migration lands a few minutes later. Code
must work while its table or column is missing (CLAUDE.md: a fallback keeps the
feature working, `isMissingColumnError`, or answers "not available yet"). When
it cannot, merge the migration alone first, wait for the run to finish
(the ledger lists it), then merge the code.

## Checking a run without reading Actions logs

Cloud sessions cannot read Actions logs (the proxy refuses those paths). Read:
- the ledger: `select name, created_by from supabase_migrations.schema_migrations where name like '2026113%' order by version` (Supabase `execute_sql`, read-only), or the Project Status page;
- the check runs of the merge commit: `gh api repos/tronmooo/portal/commits/<sha>/check-runs --jq '.check_runs[] | "\(.name) \(.status) \(.conclusion)"'` (`apply (owner-approved)` in `waiting`/`queued` = waiting for the owner);
- the open issue "Database migrations need attention".

## One-time setup (owner)

Done once in GitHub (Settings → Environments); nothing else is needed per
migration:

1. **Environment `production-db`** — Deployment branches and tags: *Selected
   branches* → `main`. No reviewers. Environment secret **`SUPABASE_DB_URL`**.
2. **Environment `production-db-approval`** — Required reviewers: the owner
   (`tronmooo`). Deployment branches: `main`. The same secret
   **`SUPABASE_DB_URL`**.
3. **`SUPABASE_DB_URL`** = Supabase dashboard → project → **Connect** →
   *Session pooler* connection string (port 5432; GitHub's runners have no
   IPv6, so not the direct `db.<ref>.supabase.co` host), with the database
   password filled in (URL-encode `@ : / ? #` in the password).

The app's code never connects with the database password (`server/` talks to
Supabase with its API keys and has no database URL). If you reset the password
to get one, anything else of yours that uses the old password (a desktop SQL
client, another tool) needs the new one.

## Rules for scheduled runs and threads

- Never call Supabase `apply_migration`, and never run DDL or a data change
  through `execute_sql`. Read-only `execute_sql` for investigation is fine.
- A migration is a file plus a merge; the pipeline applies it. Record the
  migration in `LEDGER.md` only once the production ledger lists it.
- A file in the approval lane: mark the request `blocked` with "waiting for the
  owner's approval in GitHub (Database migrations run <link>)" and move on. Do
  not re-push or re-run to get past it.
- Data changes a person asked for are written as their own guarded file (count
  the rows first and refuse more than were approved, as
  `20261130_tracker_orphans_retire.sql` does).
