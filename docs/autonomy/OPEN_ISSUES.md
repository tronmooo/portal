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
7. **CI's `chat` shard has never run a chat scenario.** The repository secret
   `ANTHROPIC_API_KEY` is empty, so `Integrity (isolated database)` reports
   `HAS_AI: false` and skips every scenario marked `chat` (32 on 2026-11-30:
   "0 pass · 32 skipped", runs 46309876185 on `main` and 46329891844). The
   shard is green because it ran nothing. Until the owner sets that secret,
   real-model scenarios run only by hand against a branch's Vercel preview as
   the smoke account (`SMOKE_API_BASE=<preview>/api SMOKE_UI_BASE=<preview>
   npx tsx tests/integrity/run.ts --only '^chat\.'`). Needs the owner: a
   secret cannot be set from a run.
8. **One unexplained phone tap timeout in CI (run 46340557562, 2026-11-30).**
   `ui-planning.event` and `ui-planning.recurring-event`, phone: after Cancel
   on the new-event form (opened from the Calendar options menu), the
   "Calendar options" button was on screen and could not be tapped for 30 s.
   Not reproduced: the same scenarios passed twice on the isolated stack, 80
   open-menu → dialog → Cancel repetitions by touch left the page pressable,
   and the next two CI runs (46344450068 and the one before the failure) were
   green. The log did not say what was in the way; `press` in
   `tests/helpers/live-browser.ts` now reports the element at the control's
   centre, the body's pointer-events and the open layers when a press cannot
   land. Suspect, unproven: a dialog opened from a dropdown menu item leaving
   the page non-interactive after it closes. Re-open with that output if it
   happens again.
9. **One unexplained missing download in CI (run 46348301226, 2026-11-30).**
   `ui-profiles.settings-export`, desktop: Export was pressed and no file
   arrived in 30 s. It takes under a second in every other run (three earlier
   CI runs, twice on the isolated stack after the failure). The step now
   reports what `/api/export` answered and what the screen said when no file
   arrives. Re-open with that output if it happens again.
10. **A deleted AI mode leaves an emptied `ai_memory:mode-<id>` preferences
    row.** By design the row is cleared, not removed (`clearedAt` stops a reply
    in flight from being saved, WA13), but nothing ever removes it: the smoke
    account held 111 such rows on 2026-11-30. Harmless to behavior; a later
    clean-up (remove a cleared row older than a day) would stop the growth.
11. **The builder's money-ledger rule is a name heuristic (verifier, 2026-11-30).**
    `isMoneyLogTab` (new-mode model proposals only; nothing stored is touched)
    misses a ledger named without its words ("Rent", "Savings deposits",
    "Paychecks", "Bills paid") — only the prompt line guards those — and takes
    a few forms that merely sound like one ("Emotional expenses", "Spending
    quality time", "Invoices sent (count)"). A form the person explicitly asked
    for ("log each rent payment") is left out of the proposal without saying
    why. Low: the tab can be added afterwards. A better answer is to say, in
    the proposal, that money is recorded in Finance.
