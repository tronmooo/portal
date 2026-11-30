# Open issues found by monitoring

Confirmed problems not yet fixed. A run moves an entry to LEDGER.md when it
ships the fix. Each entry says how it was observed.

1. **Migration `20260918_artifact_share_token_unique` not applied in production.**
   Index `artifacts_share_token_uq` is absent (pg_indexes, 2026-11-30). Check
   for duplicate share tokens before creating it.
2. **Trigger `trg_cascade_tracker_soft_delete` (migration 20260729) missing in
   production.** 3 live tracker entries sit on soft-deleted trackers
   (2026-11-30 count). Restoring the trigger is additive; soft-deleting the 3
   orphaned entries changes user rows and needs the owner's approval.
3. **Supabase advisors (2026-11-30):** leaked password protection off;
   `auth_rls_initplan` on `ai_chat_runs`.
4. **Needs review, likely superseded:** objects from
   `20260725_profiles_owner_rls`, `20260511_ownership_invariant`,
   `20260511_linkage_v2` are absent in production.
