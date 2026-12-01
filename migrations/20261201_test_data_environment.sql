-- Test data is an ACCOUNT, or a row's data_environment — never a name.
--
-- Owner, 2026-12-01: "Test and production data must be distinguished using
-- reliable structural metadata and enforced access boundaries, not naming
-- conventions or string matching. Audit existing records and migrate legacy
-- test data safely without affecting legitimate customer information."
--
-- Until now a row was "test data" when its name looked like one (shared/
-- test-data.ts: /^SMOKE[_ ]/, /^QA TEST/, …), applied by some screens and not
-- others: the smoke account's net-worth tile read $175,000 beside a popup and
-- graph reading $0. This file replaces the heuristic with two structural facts:
--
-- 1. account_environments: which ACCOUNTS are test accounts. A request a test
--    harness marks (X-Portol-Test-Run) may write only into one of these
--    (server/account-environment.ts); inside any account its own records are
--    its records and count in its own totals.
-- 2. data_environment on every table a person's records live in: 'production'
--    by default; 'test' is the explicit per-row marker. The storage read
--    layer (server/storage-data-environment.ts) excludes 'test' rows from
--    every read — lists and totals alike.
--
-- ── Legacy rows (read-only production audit, 2026-12-01) ──────────────────
-- Outside the test accounts exactly 5 rows across 3 accounts were genuine
-- leftovers of QA runs. They are marked 'test' below, matched by their exact
-- text AND the day they were created; nothing else is touched. No account id
-- or e-mail of a real person appears here (the repository is public).
--
-- ── Deploy safety ──────────────────────────────────────────────────────────
-- It changes existing rows and reads auth.users, so the pipeline holds it for
-- the owner's approval in GitHub. The code works without it: a missing column
-- reads every row as production, a missing table enforces nothing. The new
-- columns are NOT NULL with a constant default (a catalog-only change on
-- Postgres 11+, no table rewrite). Guarded: if more than the approved rows
-- qualify, nothing changes and the file fails. Re-runnable: a second run finds
-- every column, the table and the rows already in place.

-- ── 1. Test accounts ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.account_environments (
  user_id     uuid        PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  environment text        NOT NULL CHECK (environment IN ('production', 'test')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- A person may read their own account's row; only the server (service role)
-- writes.
ALTER TABLE public.account_environments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can view own account_environments" ON public.account_environments;
CREATE POLICY "Users can view own account_environments" ON public.account_environments
  FOR SELECT USING ((SELECT auth.uid()) = user_id);
REVOKE INSERT, UPDATE, DELETE ON public.account_environments FROM anon, authenticated;
REVOKE ALL ON public.account_environments FROM anon;

-- The dedicated smoke account (tests/smoke/fixture/account.ts) and the second
-- integrity account (tests/integrity/framework.ts, the account that is only
-- ever refused things). Both addresses are already public in the repository.
INSERT INTO public.account_environments (user_id, environment)
SELECT u.id, 'test'
  FROM auth.users u
 WHERE lower(u.email) IN ('portol-smoke@aol.com', 'testfix2026@aol.com')
ON CONFLICT (user_id) DO UPDATE SET environment = 'test';

-- ── 2. The per-row marker ──────────────────────────────────────────────────
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.incomes ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.trackers ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.habits ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.goals ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.journal_entries ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));
ALTER TABLE public.artifacts ADD COLUMN IF NOT EXISTS data_environment text NOT NULL DEFAULT 'production' CHECK (data_environment IN ('production', 'test'));

-- ── 3. The 5 legacy QA rows in real accounts ───────────────────────────────
DO $$
DECLARE
  n_profiles bigint;
  n_expenses bigint;
  n_tasks    bigint;
BEGIN
  SELECT count(*) INTO n_profiles FROM public.profiles p
   WHERE p.data_environment = 'production'
     AND p.user_id NOT IN (SELECT user_id FROM public.account_environments WHERE environment = 'test')
     AND p.name = 'Test Child QA' AND p.created_at::date = DATE '2026-08-20';
  SELECT count(*) INTO n_expenses FROM public.expenses e
   WHERE e.data_environment = 'production'
     AND e.user_id NOT IN (SELECT user_id FROM public.account_environments WHERE environment = 'test')
     AND ((e.description = 'Audit test' AND e.created_at::date = DATE '2026-04-16')
       OR (e.description = 'QA TEST expense' AND e.created_at::date = DATE '2026-09-17'));
  SELECT count(*) INTO n_tasks FROM public.tasks t
   WHERE t.data_environment = 'production'
     AND t.user_id NOT IN (SELECT user_id FROM public.account_environments WHERE environment = 'test')
     AND ((t.title = 'Test QA task' AND t.created_at::date = DATE '2026-04-03')
       OR (t.title = 'Audit test task' AND t.created_at::date = DATE '2026-04-30'));
  IF n_profiles > 1 OR n_expenses > 2 OR n_tasks > 2 THEN
    RAISE EXCEPTION 'test_data_environment: % profile(s), % expense(s), % task(s) qualify; the audit approved 1, 2 and 2. Nothing changed.',
      n_profiles, n_expenses, n_tasks;
  END IF;

  UPDATE public.profiles p SET data_environment = 'test'
   WHERE p.data_environment = 'production'
     AND p.user_id NOT IN (SELECT user_id FROM public.account_environments WHERE environment = 'test')
     AND p.name = 'Test Child QA' AND p.created_at::date = DATE '2026-08-20';
  UPDATE public.expenses e SET data_environment = 'test'
   WHERE e.data_environment = 'production'
     AND e.user_id NOT IN (SELECT user_id FROM public.account_environments WHERE environment = 'test')
     AND ((e.description = 'Audit test' AND e.created_at::date = DATE '2026-04-16')
       OR (e.description = 'QA TEST expense' AND e.created_at::date = DATE '2026-09-17'));
  UPDATE public.tasks t SET data_environment = 'test'
   WHERE t.data_environment = 'production'
     AND t.user_id NOT IN (SELECT user_id FROM public.account_environments WHERE environment = 'test')
     AND ((t.title = 'Test QA task' AND t.created_at::date = DATE '2026-04-03')
       OR (t.title = 'Audit test task' AND t.created_at::date = DATE '2026-04-30'));
  RAISE NOTICE 'test_data_environment: marked % profile(s), % expense(s), % task(s) as test data', n_profiles, n_expenses, n_tasks;
END $$;

-- ── 4. The AI mode library: a cross-account surface ────────────────────────
-- An entry carries its author's environment. The server lists, installs and
-- accepts reports only within the caller's own environment
-- (server/ai-mode-library.ts), and the report count is taken over reporters
-- of the entry's environment only, so a test account's reports never hide a
-- real person's entry. Guarded by to_regclass: if the library tables are not
-- in this database, this part changes nothing.
ALTER TABLE IF EXISTS public.ai_mode_library ADD COLUMN IF NOT EXISTS author_environment text NOT NULL DEFAULT 'production' CHECK (author_environment IN ('production', 'test'));
DO $$
BEGIN
  IF to_regclass('public.ai_mode_library') IS NOT NULL THEN
    UPDATE public.ai_mode_library l SET author_environment = 'test'
     WHERE l.author_environment <> 'test'
       AND l.author_id IN (SELECT user_id FROM public.account_environments WHERE environment = 'test');
  END IF;
END $$;

-- Record one person's report and recount over reporters of the ENTRY's
-- environment (a reporter with no account_environments row is production).
CREATE OR REPLACE FUNCTION public.ai_mode_library_report(p_id uuid, p_reporter uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  n integer;
  entry_env text;
BEGIN
  INSERT INTO public.ai_mode_library_reports (library_id, reporter_id) VALUES (p_id, p_reporter) ON CONFLICT DO NOTHING;
  SELECT l.author_environment INTO entry_env FROM public.ai_mode_library l WHERE l.id = p_id;
  SELECT count(*) INTO n
    FROM public.ai_mode_library_reports r
    LEFT JOIN public.account_environments e ON e.user_id = r.reporter_id
   WHERE r.library_id = p_id
     AND COALESCE(e.environment, 'production') = COALESCE(entry_env, 'production');
  UPDATE public.ai_mode_library SET reports = n WHERE id = p_id;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.ai_mode_library_report(uuid, uuid) FROM PUBLIC, anon, authenticated;
