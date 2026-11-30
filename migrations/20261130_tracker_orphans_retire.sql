-- Retire the live tracker entries that sit on already-deleted trackers.
-- Owner-approved on a decision card, 2026-11-30 02:19 UTC, for the 3 entries
-- the Project Status audit found. It changes existing rows, so the pipeline
-- also holds it for the owner's approval in GitHub.
--
-- It marks the entries deleted with their tracker's own deleted_at (the same
-- value the trigger in 20261130_tracker_soft_delete_cascade.sql writes), so
-- restoring the tracker restores them. Nothing is removed.
--
-- Guarded: if more than the 3 approved entries qualify by the time it runs,
-- it changes nothing and fails, so a larger change goes back to the owner.
-- Re-runnable: a second run finds 0 rows.
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n
    FROM public.tracker_entries te
    JOIN public.trackers t ON t.id = te.tracker_id
   WHERE t.deleted_at IS NOT NULL AND te.deleted_at IS NULL;
  IF n > 3 THEN
    RAISE EXCEPTION 'tracker_orphans_retire: % entries qualify, the owner approved 3; nothing changed', n;
  END IF;
  UPDATE public.tracker_entries te
     SET deleted_at = t.deleted_at
    FROM public.trackers t
   WHERE t.id = te.tracker_id
     AND t.deleted_at IS NOT NULL
     AND te.deleted_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'tracker_orphans_retire: retired % entr(y/ies)', n;
END $$;
