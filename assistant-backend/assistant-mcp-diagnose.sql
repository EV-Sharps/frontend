-- Run in the SQL Editor for project nkdhryqpiulrepmphwmt.
-- Use the SQL Editor's normal postgres role. No SET ROLE is needed or attempted.
-- Read-only: checks the registry, Auth's grants, RLS policies and deployed hook.
-- A SELECT grant does not by itself prove that RLS lets Auth see the client row.
-- No tokens, client secrets or personal profile data are returned.
select
  current_user as checked_as,
  current_database() as database_name,
  now() as checked_at,
  exists (
    select 1 from evsharps_connector.clients
    where client_id = 'd90985a0-904d-4bbf-890d-590715ec23a1'::uuid
  ) as client_visible_to_sql_editor,
  (
    select resource_url from evsharps_connector.clients
    where client_id = 'd90985a0-904d-4bbf-890d-590715ec23a1'::uuid
  ) as resource_url,
  pg_get_userbyid(c.relowner) as registry_owner,
  c.relrowsecurity as registry_rls_enabled,
  c.relforcerowsecurity as registry_rls_forced,
  has_schema_privilege(
    'supabase_auth_admin', 'evsharps_connector', 'USAGE'
  ) as auth_registry_schema_access,
  has_table_privilege(
    'supabase_auth_admin', c.oid, 'SELECT'
  ) as auth_registry_select_grant,
  (
    select rolbypassrls from pg_catalog.pg_roles
    where rolname = 'supabase_auth_admin'
  ) as auth_role_bypasses_rls,
  coalesce((
    select jsonb_agg(jsonb_build_object(
      'name', policyname,
      'roles', roles,
      'command', cmd,
      'permissive', permissive,
      'using', qual,
      'with_check', with_check
    ) order by policyname)
    from pg_catalog.pg_policies
    where schemaname = 'evsharps_connector' and tablename = 'clients'
  ), '[]'::jsonb) as registry_policies,
  has_schema_privilege(
    'supabase_auth_admin', 'public', 'USAGE'
  ) as auth_hook_schema_access,
  has_function_privilege(
    'supabase_auth_admin',
    p.oid,
    'EXECUTE'
  ) as auth_hook_execute_access,
  pg_get_userbyid(p.proowner) as hook_owner,
  p.prosecdef as hook_security_definer,
  pg_get_functiondef(p.oid) as deployed_hook_definition
from pg_catalog.pg_class c
left join pg_catalog.pg_proc p
  on p.oid = to_regprocedure('public.evsharps_connector_access_token(jsonb)')
where c.oid = 'evsharps_connector.clients'::regclass;
