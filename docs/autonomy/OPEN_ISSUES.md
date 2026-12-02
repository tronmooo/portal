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
8. **Resolved 2026-11-30: "next Tuesday" said on a Monday** is the Tuesday of
   the following Monday–Sunday week (owner ruling; `nextNamedWeekday`).
9. **Resolved 2026-11-30 except PR 84:** 6, 57, 58, 73 closed as superseded
   (evidence on each PR); 59 closed with three behaviours rebuilt; 86 merged
   onto main. **PR 84 (liability Overview as a plain list) needs the owner:**
   its design contradicts the written rule L0. Original note: 86
   (nutrition engine, 218 commits behind), 84, 73, 59, 58, 57 and 6 (1,749
   behind) all conflict with `main`. Each needs to be rebuilt on today's
   `main` or closed; several are likely superseded by later work in the same
   area (asset page P0, valuation P2, chat intent I15/I16/I19).
10. **Investigated 2026-11-30, no repair made: same-named profiles (item 5).**
   Read-only SQL on production: 15 groups, 3 accounts, none the smoke
   account, every member with different field content. 11 groups sit under
   DIFFERENT parents or carry different amounts / due days / source
   obligation ids: they are separate records that share a name (one
   subscription per person, two plans with one provider) — legitimate. Four
   groups share a parent: two differ in amount and due day (legitimate); two
   remain possible duplicates (a utility bill pair with the same amount and
   due day, each with 2 recorded payments of its own; a vehicle pair created
   14 minutes apart, one with an expense). Neither can be proven a duplicate
   from the rows alone and both hold a person's own history, so nothing was
   merged: merging on a guess would rewrite real financial records. Same-named
   non-person profiles are allowed by product policy.
11. **Investigated 2026-11-30, not an inconsistency: 168 check-ins on
   soft-deleted habits.** A deleted habit is in Trash and can be restored, so
   its check-ins are kept on purpose. Every read of `habit_checkins`
   (`server/supabase-storage.ts`, 10 call sites) is scoped to the ids of live
   habits or to one habit by id; no stat counts a deleted habit's check-ins.
12. **Blocked on access, 2026-11-30:** (a) leaked-password protection is an
   Auth setting with no management tool in this environment — the owner
   switches it on in the Supabase dashboard (Authentication → Sign In /
   Providers → Password). (b) Vercel environment variables cannot be listed
   from a session (403), so `ADMIN_EMAILS` is checked through
   `GET /api/diagnostics/schema` → `adminEmailsConfigured`.
13. **Owner action (2026-11-30): `ADMIN_EMAILS` is not set in production**
   (`GET /api/diagnostics/schema` → `adminEmailsConfigured: false`). The
   built-in default in `server/auth.ts` therefore stays, or the owner would
   lose the admin routes. Set the variable in Vercel (production and preview),
   redeploy, confirm the flag reads true, then remove the default.
14. **Unfinished-feature inventory (2026-11-30), not yet done:** Google
   Calendar has no way to connect an account (sync is hidden until one exists);
   finance transfers / recurring and document send-by-e-mail have a server and
   no screen; `/api/captures` and `/api/entity-links` routes and the
   OnboardingWizard / QuickCreateFab files are unreachable; the weekly review
   has no schedule; Fill In does not take Word or spreadsheet forms; a memory
   cannot be edited in place; lifecycle dates are not on the Executive Timeline.
15. **Seen on production, minor (2026-11-30):** a two-tap confirm armed just
   before a background refresh lands is lost (the second tap arms again; safe
   direction). Building an AI mode takes ~25 s and a chat turn up to 18 s.
16. **On the document review, the app's own bookkeeping is listed as extracted
   data.** Seen 2026-12-02 on the isolated stack (a vehicle service receipt
   reached from Chat): a row "Calendar Opt Out [\"serviceDate\"]" among the
   extracted fields, and Document Details showing the document's name under
   "Category". Not investigated. (The scenario that found it,
   `ui-gaps-b.upload-review-confirm`, was rewritten for the redesigned review
   the same day and passes.)
17. **A bank sync does not tell open screens anything.** `server/finance-sync.ts`
   writes connected accounts and transactions without the write journal, and
   no `/api/finance/*` key is in the client's domain map
   (`client/src/lib/cache-bus.ts`), so a sync that runs elsewhere (the webhook,
   the cron, another device) is not shown until the three-minute stale time
   passes and the page is opened again. Found 2026-12-02 through
   `ui-gaps-b.connected-bank-edit`, whose phone surface showed the desktop
   surface's bank. Remediation register F85 (same category); no production
   use of connected banks yet.
18. **`ui-gaps-a.ai-mode` failed once in CI on its phone surface** ("the builder
   answers with a proposal to review", then a 15 s wait for
   `mode-review-discard`; branch head cce2147, 2026-12-02) and passes on the
   isolated stack locally, alone and in sequence. Not reproduced.

