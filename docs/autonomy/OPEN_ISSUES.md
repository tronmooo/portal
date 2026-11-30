# Open issues found by monitoring

Confirmed problems not yet fixed. A run moves an entry to LEDGER.md when it
ships the fix. Each entry says how it was observed.

1. **Migration `20260918_artifact_share_token_unique` not applied in production.**
   Index `artifacts_share_token_uq` is absent (pg_indexes, 2026-11-30). Check
   for duplicate share tokens before creating it.
   Audit 2026-11-30 02:05 UTC: still absent; 0 duplicate share tokens, so the
   index can be created as-is. Applying it was refused by this run's tool
   permissions, so it is waiting on the owner (dashboard request, P1).
   **Fixed 2026-11-30 02:20 UTC:** applied from the setup thread; see LEDGER.md.
2. **Trigger `trg_cascade_tracker_soft_delete` (migration 20260729) missing in
   production.** 3 live tracker entries sit on soft-deleted trackers
   (2026-11-30 count). Restoring the trigger is additive; soft-deleting the 3
   orphaned entries changes user rows and needs the owner's approval.
   Audit 2026-11-30 02:05 UTC: trigger still absent, still 3 live entries on
   soft-deleted trackers. Applying the trigger-only part was refused by this
   run's tool permissions, so it is waiting on the owner (dashboard request, P1).
3. **Supabase advisors (2026-11-30):** leaked password protection off;
   `auth_rls_initplan` on `ai_chat_runs`.
4. **Needs review, likely superseded:** objects from
   `20260725_profiles_owner_rls`, `20260511_ownership_invariant`,
   `20260511_linkage_v2` are absent in production.
5. **Historic duplicate rows, none new (audit 2026-11-30).** Read-only counts:
   15 live profile groups with the same user, type and name (3 users, newest
   2026-07-03, none in the last 7 days); 3 event groups created in the same
   minute with the same title/date/time (1 user, newest 2026-04-29); 3
   same-day check-in pairs on habits with target_per_day 1 (2 users, newest
   2026-09-02). Merging them changes user rows and needs the owner. 165
   check-ins belong to soft-deleted habits (habit_checkins has no deleted_at);
   check that no stat query counts them.
6. **Chat intent vs. tool disagreements (Vercel runtime logs, 2026-11-29
   15:29-15:30 UTC, 1 user):** an expense create/update turn wrote
   `create_account` / `update_account_balance` to a profile, and note/task
   create turns ran update tools. Telemetry only (calls were allowed); look
   for a reproducible prompt before changing routing. PR 59 (chat intent)
   touches this area, so coordinate with it.
7. **Net worth delta wrong after deleting an asset on the phone (intermittent).**
   Audit 2026-11-30 13:4x UTC on production 0bd1bd8, `ui-profiles.asset-delete`
   seed 20787: the desktop pass was right; on the phone pass the account's
   `financeSnapshot.totalAssetValue` fell by 81,500 for a 2,525 asset and the
   Net worth tile read $92,200 where 96,025 was expected. An immediate re-run
   passed. Issue 87 (2026-11-28) shows the same check failing the other way
   ("got 0", desktop). Either the before/after snapshot is served from a stale
   memo (the delete is made by the browser, so the runner's read-your-writes
   token does not carry it), or another asset's value moves during the run
   (valuation sweep on opening Assets). Find which before changing code.
   **Root cause 2026-11-30 (run-20261130T1424Z):** the second. The smoke
   account's seeded house and car had no `valuationMode`, so they were
   auto-valued: a read at 14:27 UTC started live valuations that later
   mirrored new estimates into them (house 500,000 -> 886,500, car
   25,000 -> 22,300; total assets 525,000 -> 1,310,880 between two reads).
   An estimate landing between the scenario's before/after reads moves the
   delta. Fix: the fixture seeds both as manual (see LEDGER.md).
8. **Owner decision wanted: "next Tuesday" said on a Monday.** The app files it
   under next week's Tuesday (the prompt's rule: "next Friday" = the Friday of
   NEXT week); tomorrow is the other honest reading. The chat check accepts
   either until the owner rules (2026-11-30, live-chat-variations-check).
9. **Old pull requests cannot be merged as they are (2026-11-30).** 86
   (nutrition engine, 218 commits behind), 84, 73, 59, 58, 57 and 6 (1,749
   behind) all conflict with `main`. Each needs to be rebuilt on today's
   `main` or closed; several are likely superseded by later work in the same
   area (asset page P0, valuation P2, chat intent I15/I16/I19).
