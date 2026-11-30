-- pipeline-allow: public_bucket:tutorial-studio
--   The bucket is public on purpose: a finished tutorial video is a link that
--   works anywhere (studio/README.md). Nothing private is written to it.
-- Tutorial Studio: the job queue between the Studio artifact and the render
-- worker (.github/workflows/tutorial-studio.yml, studio/).
--
-- The artifact queues a job through the owner's Supabase connector
-- (studio_enqueue, callable only by the database owner role, never by a
-- browser). The worker signs in as the dedicated smoke account and claims,
-- updates and finishes jobs under row-level security: every row belongs to
-- that account, and nothing here touches a real user's data.
--
-- Finished videos are kept twice: in the public `tutorial-studio` bucket (a
-- link that works anywhere) and as base64 chunks in studio_job_chunks, which
-- is how the artifact, whose page has no network access, reads the bytes
-- through the connector.

create table if not exists public.studio_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  prompt text not null check (char_length(prompt) between 3 and 4000),
  plan jsonb,
  options jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued','claimed','recording','narrating','rendering','uploading','done','failed','cancelled')),
  progress integer not null default 0 check (progress between 0 and 100),
  stage text,
  log jsonb not null default '[]'::jsonb,
  result jsonb,
  video_url text,
  thumb_url text,
  captions_vtt text,
  thumbnail_b64 text,
  video_bytes integer,
  chunk_count integer,
  error text,
  worker text,
  attempts integer not null default 0,
  claimed_at timestamptz,
  heartbeat_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists studio_jobs_queue_idx on public.studio_jobs (status, created_at);

create table if not exists public.studio_job_chunks (
  job_id uuid not null references public.studio_jobs(id) on delete cascade,
  idx integer not null check (idx >= 0),
  data text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  primary key (job_id, idx)
);

create table if not exists public.studio_ui_map (
  key text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  map jsonb not null,
  captured_at timestamptz not null default now()
);

alter table public.studio_jobs enable row level security;
alter table public.studio_job_chunks enable row level security;
alter table public.studio_ui_map enable row level security;

drop policy if exists studio_jobs_owner on public.studio_jobs;
create policy studio_jobs_owner on public.studio_jobs
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists studio_job_chunks_owner on public.studio_job_chunks;
create policy studio_job_chunks_owner on public.studio_job_chunks
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists studio_ui_map_owner on public.studio_ui_map;
create policy studio_ui_map_owner on public.studio_ui_map
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

create or replace function public.studio_touch_updated_at() returns trigger
language plpgsql set search_path = public as $$ begin new.updated_at := now(); return new; end $$;
drop trigger if exists studio_jobs_touch on public.studio_jobs;
create trigger studio_jobs_touch before update on public.studio_jobs
  for each row execute function public.studio_touch_updated_at();

-- Queue a job for the smoke account. Owner role only (the Supabase connector):
-- a browser holding the anon key cannot call it.
create or replace function public.studio_enqueue(p_prompt text, p_plan jsonb default null, p_options jsonb default '{}'::jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_user uuid;
  v_id uuid;
begin
  select id into v_user from auth.users where email = 'portol-smoke@aol.com';
  if v_user is null then raise exception 'studio: smoke account missing'; end if;
  insert into public.studio_jobs (user_id, prompt, plan, options)
    values (v_user, p_prompt, p_plan, coalesce(p_options, '{}'::jsonb))
    returning id into v_id;
  return v_id;
end $$;
revoke all on function public.studio_enqueue(text, jsonb, jsonb) from public, anon, authenticated;

-- The worker claims the oldest queued job (or one whose worker stopped
-- heartbeating for 15 minutes) atomically, as the signed-in smoke account.
create or replace function public.studio_claim_job(p_worker text)
returns setof public.studio_jobs language plpgsql security invoker set search_path = public as $$
begin
  return query
  update public.studio_jobs j
     set status = 'claimed', worker = p_worker, claimed_at = now(), heartbeat_at = now(),
         attempts = j.attempts + 1, error = null, progress = 1, stage = 'Starting'
   where j.id = (
     select q.id from public.studio_jobs q
      where q.user_id = auth.uid()
        and (q.status = 'queued'
             or (q.status in ('claimed','recording','narrating','rendering','uploading')
                 and q.heartbeat_at < now() - interval '15 minutes' and q.attempts < 3))
      order by q.created_at
      limit 1
      for update skip locked)
  returning j.*;
end $$;
revoke all on function public.studio_claim_job(text) from public, anon;
grant execute on function public.studio_claim_job(text) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tutorial-studio', 'tutorial-studio', true, 52428800,
        array['video/mp4','image/jpeg','image/png','text/vtt','text/plain','application/x-subrip','application/json'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists studio_bucket_write on storage.objects;
create policy studio_bucket_write on storage.objects for insert to authenticated
  with check (bucket_id = 'tutorial-studio' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists studio_bucket_update on storage.objects;
create policy studio_bucket_update on storage.objects for update to authenticated
  using (bucket_id = 'tutorial-studio' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists studio_bucket_read on storage.objects;
create policy studio_bucket_read on storage.objects for select to authenticated
  using (bucket_id = 'tutorial-studio' and (storage.foldername(name))[1] = auth.uid()::text);
