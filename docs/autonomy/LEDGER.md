# Autonomous development ledger

Completed work, newest first. A run checks this before picking an item and does
not redo anything listed here unless a new failure re-opens it. One line per
item: date (UTC) · item · commit · evidence.

- 2026-11-30 · ui-profiles.asset-delete intermittent (net worth fell 81,500 for a 2,525 delete; OPEN_ISSUES 7): the smoke fixture's seeded house and car were auto-valued, so estimates landed mid-run and moved account totals. tests/smoke/fixture/seed.ts seeds both with valuationMode "manual"; guard in tests/live-gate-rate-limit.test.ts (fails with the seed change stashed). Test-fixture only, no product change · (this commit) · pre-push contracts 105/105 with the new seed; reseeded house/car read back manual, valuations/status auto false; ui-profiles.asset-delete pass on portol.me; verifier verdict in run-20261130T1424Z
- 2026-11-30 · Production monitor never ran: GitHub's */15 schedule had 0 runs in 5 h after reaching main (other schedules here start hours late). monitor.yml now also runs on workflow_run after every "Production serves main" check (each push to main); DASHBOARD.md section 2 has runs probe production themselves when the workflow is silent for an hour. Guard tests/monitor-workflow.test.ts · (this commit) · local probe vs portol.me 07:45 UTC all checks ok; verifier verdict in run-20261130T0742Z
- 2026-11-30 · Live E2E red intermittently on main (ceeffd1 scenario 13, 8a73c2b scenario 5): the scenario suite's own api() never sent the X-Data-Version read-your-writes token, so reads after writes hit another instance's pre-write cache. Shared createVersionTracker() in tests/smoke/fixture/api.ts, used by tests/live-scenarios.test.ts; guard tests/live-gate-read-your-writes.test.ts. Test-only, no product change · (this commit) · live suite vs portol.me 17/17 passed 03:13-03:24 UTC; verifier APPROVE
- 2026-11-30 · Development and verification stages, 15-minute production monitor, 6-hour audits, priority order · (this commit) · docs/autonomy/README.md, .github/workflows/monitor.yml
- 2026-11-30 · Applied index `artifacts_share_token_uq` (migration 20260918) in production after re-checking 0 duplicate tokens · no code change · pg_indexes
- 2026-11-30 · First light audit (read-only SQL counts, advisors, Vercel runtime errors 12h, tsc 0 errors, vitest 593 files / 8835 tests passed on d2ee666); findings in OPEN_ISSUES.md 1, 2, 5, 6 · (this commit) · dashboard requests audit-20261130-*
- 2026-11-30 · Autonomy runbook, ledger and dashboard controls set up · (this commit) · docs/autonomy/README.md
