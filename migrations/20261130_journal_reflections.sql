-- Re-triggered 2026-11-30 after SUPABASE_DB_URL was corrected (first run: password refused).
-- AI Reflection on a journal entry (owner request 2026-11-30: "an optional
-- button called AI Reflection inside each journal entry … Save the generated
-- reflection alongside the journal entry so users can revisit it later").
--
-- One row per entry: the reflection the person last asked for. It is the
-- AI's own record, written only when the person presses the button (never
-- on its own), and it never changes the entry. `entry_fingerprint` is the
-- entry's text as it was reflected on (shared/journal-reflection.ts), so the
-- panel can say when the entry has changed since.
--
-- ── Deploy safety ──────────────────────────────────────────────────────────
-- Additive: one new table; nothing existing is touched. Deleting an entry or
-- an account deletes its reflection. While the table is missing the server
-- answers "AI Reflection isn't available yet" (never "no reflection").
-- Re-running is a no-op.

CREATE TABLE IF NOT EXISTS public.journal_reflections (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  entry_id          uuid        NOT NULL REFERENCES public.journal_entries (id) ON DELETE CASCADE,
  reflection        jsonb       NOT NULL,
  entry_fingerprint text        NOT NULL,
  model             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT journal_reflections_entry_uq UNIQUE (user_id, entry_id)
);
CREATE INDEX IF NOT EXISTS journal_reflections_entry_idx ON public.journal_reflections (entry_id);

-- The server writes on the person's behalf; a person's own token may read and
-- delete only their own rows.
ALTER TABLE public.journal_reflections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can view own journal_reflections" ON public.journal_reflections;
CREATE POLICY "Users can view own journal_reflections" ON public.journal_reflections
  FOR SELECT USING ((SELECT auth.uid()) = user_id);
DROP POLICY IF EXISTS "Users can delete own journal_reflections" ON public.journal_reflections;
CREATE POLICY "Users can delete own journal_reflections" ON public.journal_reflections
  FOR DELETE USING ((SELECT auth.uid()) = user_id);
REVOKE INSERT, UPDATE ON public.journal_reflections FROM anon, authenticated;
REVOKE ALL ON public.journal_reflections FROM anon;
