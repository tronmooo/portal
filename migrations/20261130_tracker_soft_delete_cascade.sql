-- Soft-deleting a tracker retires its live entries; restoring it restores
-- exactly the entries that went down with it. This is part 2 of
-- migrations/20260729_tracker_entry_orphans.sql, which was merged in July but
-- never applied to production (the Project Status audit, 2026-11-30, found the
-- trigger missing and 3 live entries sitting on deleted trackers; those are
-- retired by 20261130_tracker_orphans_retire.sql).
--
-- SECURITY DEFINER so a tracker's entries follow it whoever's row-level
-- security view the update came through (shared trackers,
-- 20260903_shared_tracker_cascade.sql). No client role may call it directly.
--
-- Re-runnable: CREATE OR REPLACE, DROP TRIGGER IF EXISTS + CREATE.
CREATE OR REPLACE FUNCTION public.cascade_tracker_soft_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    IF NEW.deleted_at IS NOT NULL THEN
      -- Tracker retired → retire its live entries.
      UPDATE public.tracker_entries
         SET deleted_at = NEW.deleted_at
       WHERE tracker_id = NEW.id
         AND deleted_at IS NULL;
    ELSE
      -- Tracker restored → restore exactly the entries that went down WITH
      -- it (matching timestamp), never entries deleted individually before.
      UPDATE public.tracker_entries
         SET deleted_at = NULL
       WHERE tracker_id = NEW.id
         AND deleted_at = OLD.deleted_at;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.cascade_tracker_soft_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_cascade_tracker_soft_delete ON public.trackers;
CREATE TRIGGER trg_cascade_tracker_soft_delete
AFTER UPDATE OF deleted_at ON public.trackers
FOR EACH ROW EXECUTE FUNCTION public.cascade_tracker_soft_delete();
