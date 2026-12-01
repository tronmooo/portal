-- Test data is marked by STRUCTURE, not by its name (owner mandate,
-- 2026-12-01: "Test and production data must be distinguished using reliable
-- structural metadata and enforced access boundaries, not naming conventions
-- or string matching. Audit existing records and migrate legacy test data
-- safely without affecting legitimate customer information.")
--
-- Until now a row was "test data" when its NAME matched one of the patterns
-- in shared/test-data.ts ("QA0918 Moving Loan", "Buy milk __qa_e2e__"), and
-- each screen applied that guess itself with its own field set — so the
-- dashboard KPI hid a test asset that the household card, the AI chat's
-- financial snapshot and net worth history still counted.
--
-- This file:
--   1. adds `is_test boolean NOT NULL DEFAULT false` to the nine record
--      tables every total reads (a new row is production data unless a test
--      harness says otherwise — never because of what it is called);
--   2. adds `test_accounts`, the registry of accounts that ARE test
--      environments as a whole (the smoke account). Their rows are not
--      flagged: the account is the boundary, and the suites must see what
--      they write;
--   3. stamps the legacy test rows that leaked into OTHER accounts, recording
--      every one in `test_data_quarantine` (table, id, account, the label that
--      matched) so the change can be reviewed and reversed:
--        UPDATE <table> SET is_test = false WHERE id IN (SELECT row_id FROM
--        test_data_quarantine WHERE table_name = '<table>');
--      Nothing is deleted and no other column changes.
--
-- Audit before writing (read-only, 2026-12-01 17:2x UTC): 138 matching rows
-- outside the smoke account, in 4 accounts, every one a QA / audit / e2e
-- fixture ("AUDIT4C9B25_Bob_task", "__qa_cascade_test__ sole income",
-- "QA0922 Avery Test Loan"). The pattern list below is the one
-- shared/test-data.ts used at runtime, translated to Postgres regex; it is
-- frozen here as history — the app no longer reads names to decide this.
--
-- Guarded: if more than 200 rows would be stamped, nothing changes and the
-- file fails, so an unexpected match goes back to the owner.
-- Re-runnable: columns/tables are IF NOT EXISTS, and a second run finds the
-- rows already flagged (0 new).

ALTER TABLE public.profiles  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.expenses  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.incomes   ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.tasks     ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.habits    ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.trackers  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.events    ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.goals     ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE public.documents ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

-- Accounts that are test environments in their entirety. Service role only.
CREATE TABLE IF NOT EXISTS public.test_accounts (
  user_id uuid PRIMARY KEY,
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.test_accounts ENABLE ROW LEVEL SECURITY;

-- The audit trail of every legacy row this file flagged. Service role only.
CREATE TABLE IF NOT EXISTS public.test_data_quarantine (
  table_name text NOT NULL,
  row_id uuid NOT NULL,
  user_id uuid,
  label text,
  quarantined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (table_name, row_id)
);
ALTER TABLE public.test_data_quarantine ENABLE ROW LEVEL SECURITY;

INSERT INTO public.test_accounts (user_id, label)
VALUES ('229685c4-8dcb-4349-8448-57fc38e6e3d2', 'smoke account (tests/smoke/fixture/account.ts)')
ON CONFLICT (user_id) DO NOTHING;

DO $$
DECLARE
  re constant text :=
    '(^AUDIT[0-9A-F]{4,})|(^AUDIT[ _-]?TEST)|(^QAMULTI[0-9])|(^QASCALE)|(^W2_[0-9])|(^SMOKE[_ ])'
    '|(^QA_TEST)|(^QA TEST)|(^EMPTYPROBE_QA)|(__qa[_a-z0-9]*__)|(__aichat_audit)|(\yTest Expense QA\y)'
    '|(_QA\y)|(\yQA[0-9]{3,}\y)|(^Test QA\y)|(^Test\y.*\yQA$)';
  -- table → the text columns its label lives in
  specs constant text[][] := ARRAY[
    ARRAY['profiles',  'name',        'NULL'],
    ARRAY['expenses',  'description', 'NULL'],
    ARRAY['incomes',   'description', 'NULL'],
    ARRAY['tasks',     'title',       'description'],
    ARRAY['habits',    'name',        'NULL'],
    ARRAY['trackers',  'name',        'NULL'],
    ARRAY['events',    'title',       'description'],
    ARRAY['goals',     'title',       'NULL'],
    ARRAY['documents', 'name',        'NULL']
  ];
  spec text[];
  total bigint := 0;
  n bigint;
  cond text;
BEGIN
  -- Count first, change nothing if the audit no longer holds.
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    cond := format('(coalesce(%I::text, '''') ~* %L OR coalesce(%s::text, '''') ~* %L)',
                   spec[2], re, CASE WHEN spec[3] = 'NULL' THEN 'NULL' ELSE quote_ident(spec[3]) END, re);
    EXECUTE format(
      'SELECT count(*) FROM public.%I t WHERE NOT t.is_test AND %s
         AND NOT EXISTS (SELECT 1 FROM public.test_accounts a WHERE a.user_id = t.user_id)',
      spec[1], cond) INTO n;
    total := total + n;
  END LOOP;
  IF total > 200 THEN
    RAISE EXCEPTION 'test_data_structural_flag: % rows qualify, the audit found 138; nothing changed', total;
  END IF;

  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    cond := format('(coalesce(%I::text, '''') ~* %L OR coalesce(%s::text, '''') ~* %L)',
                   spec[2], re, CASE WHEN spec[3] = 'NULL' THEN 'NULL' ELSE quote_ident(spec[3]) END, re);
    EXECUTE format(
      'INSERT INTO public.test_data_quarantine (table_name, row_id, user_id, label)
       SELECT %L, t.id, t.user_id, left(coalesce(t.%I::text, ''''), 200) FROM public.%I t
        WHERE NOT t.is_test AND %s
          AND NOT EXISTS (SELECT 1 FROM public.test_accounts a WHERE a.user_id = t.user_id)
       ON CONFLICT (table_name, row_id) DO NOTHING',
      spec[1], spec[2], spec[1], cond);
    EXECUTE format(
      'UPDATE public.%I t SET is_test = true
        WHERE NOT t.is_test
          AND t.id IN (SELECT q.row_id FROM public.test_data_quarantine q WHERE q.table_name = %L)',
      spec[1], spec[1]);
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE 'test_data_structural_flag: % flagged % row(s)', spec[1], n;
  END LOOP;
END $$;

-- Both new tables are read and written by the service role only (the
-- migration pipeline and server-side audits): the same explicit deny as
-- 20260918_service_role_only_tables_deny_all.sql, so the lock does not rest
-- on RLS alone.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['test_accounts','test_data_quarantine'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS deny_all ON public.%I', t);
    EXECUTE format('CREATE POLICY deny_all ON public.%I FOR ALL USING (false) WITH CHECK (false)', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
  END LOOP;
END $$;
