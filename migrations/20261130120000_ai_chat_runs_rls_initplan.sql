-- Supabase performance advisor (auth_rls_initplan), 2026-11-30: the policy on
-- ai_chat_runs called auth.uid() once PER ROW. Wrapped in a sub-select the
-- planner evaluates it once per statement. Same rule, same roles, same rows:
-- a person reads and writes only their own chat runs.
-- Re-runnable: the policy is dropped if present, then created.
drop policy if exists ai_chat_runs_owner on public.ai_chat_runs;
create policy ai_chat_runs_owner on public.ai_chat_runs
  as permissive for all to public
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
