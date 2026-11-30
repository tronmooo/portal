// The database security checks the migration pipeline runs before and after
// every migration, inside the migration's own transaction
// (scripts/db/migrate.ts). Each row is one finding, named by a stable key; a
// key that is present AFTER the migration and was not present BEFORE is a
// finding the migration introduced, and the migration is rolled back unless
// the file names that key in a `-- pipeline-allow: <key>` line (which also
// sends it to the owner's approval lane, scripts/db/migration-safety.ts).
//
// Reads the catalog only. Keys hold object names, never row data.
export const SECURITY_FINDINGS_SQL = `
with
pub_tables as (
  select c.oid, c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner) as owner
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p')
),
findings as (
  -- 1. a public table that row-level security does not guard
  select 'no_rls:' || relname as key, 'public.' || relname || ' has row-level security off' as detail
  from pub_tables where not relrowsecurity
  union all
  -- 2. a policy that lets every row through for a client role
  select 'open_policy:' || tablename || ':' || policyname,
         'policy ' || policyname || ' on public.' || tablename || ' passes every row (' || cmd || ')'
  from pg_policies
  where schemaname = 'public'
    and (roles && array['public','anon','authenticated']::name[])
    and (coalesce(qual, '') ~* '^\\(?\\s*true\\s*\\)?$' or coalesce(with_check, '') ~* '^\\(?\\s*true\\s*\\)?$')
  union all
  -- 3. a SECURITY DEFINER function a browser can call
  select 'definer_exec:' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         'SECURITY DEFINER function public.' || p.proname || ' is executable by ' ||
         concat_ws(', ',
           case when has_function_privilege('anon', p.oid, 'EXECUTE') then 'anon' end,
           case when has_function_privilege('authenticated', p.oid, 'EXECUTE') then 'authenticated' end)
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prosecdef
    and p.prorettype <> 'trigger'::regtype
    and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  union all
  -- 4. a SECURITY DEFINER function with no fixed search_path
  select 'definer_no_search_path:' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         'SECURITY DEFINER function public.' || p.proname || ' has no SET search_path'
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prosecdef
    and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%')
  union all
  -- 5. a view that reads past row-level security
  select 'view_no_invoker:' || c.relname, 'view public.' || c.relname || ' does not use security_invoker'
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('v','m')
    and not coalesce(c.reloptions::text[] && array['security_invoker=true','security_invoker=on'], false)
  union all
  -- 6. a public table owned by someone other than the project's owner roles
  select 'owner:' || relname || ':' || owner, 'public.' || relname || ' is owned by ' || owner
  from pub_tables where owner not in ('postgres', 'supabase_admin')
  union all
  -- 7. a public storage bucket (anyone with the link reads it)
  select 'public_bucket:' || b.id, 'storage bucket ' || b.id || ' is public'
  from storage.buckets b where b.public
  union all
  -- 8. a table a client role may write that row-level security does not guard
  select 'client_write_no_rls:' || t.relname, 'anon/authenticated may write public.' || t.relname || ' without row-level security'
  from pub_tables t
  where not t.relrowsecurity
    and (has_table_privilege('anon', t.oid, 'INSERT,UPDATE,DELETE') or has_table_privilege('authenticated', t.oid, 'INSERT,UPDATE,DELETE'))
)
select key, detail from findings order by key
`;

/** Same checks where the storage schema does not exist (a bare Postgres). */
export function securityFindingsSql(hasStorage: boolean): string {
  if (hasStorage) return SECURITY_FINDINGS_SQL;
  return SECURITY_FINDINGS_SQL.replace(/union all\s+-- 7\.[\s\S]*?where b\.public\s+/, "");
}
