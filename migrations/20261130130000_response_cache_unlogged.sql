-- The shared response cache is disposable: every row can be recomputed, rows
-- expire in a minute, and the app already treats a missing row as a miss.
-- As a logged table each cache fill was written twice (heap + write-ahead
-- log): pg_stat_statements on 2026-11-30 showed its upsert as the largest
-- single source of WAL in the database (572 MB over 117,711 writes), ahead of
-- every table that holds a person's data. UNLOGGED keeps the table and its
-- indexes and policy and stops logging its writes. The one cost is that the
-- table is emptied after a database crash, which for a cache is a cold start.
-- Re-runnable: setting it again is a no-op.
alter table public.response_cache set unlogged;
