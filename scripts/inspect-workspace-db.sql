-- Read the effective privileges of the application connection and browser roles.
begin read only;
set local search_path = pg_catalog;

with protected_names(name) as (
  values
    ('approval_requests'), ('audit_events'), ('auth_accounts'), ('auth_sessions'),
    ('connection_secrets'), ('dataset_rows'), ('dataset_versions'), ('eval_results'),
    ('eval_runs'), ('eval_set_versions'), ('gate_results'), ('project_api_keys'),
    ('prompt_versions'), ('queue_messages'), ('run_plans'), ('run_samples'),
    ('workflow_events'), ('workflow_runs')
),
protected_tables as (
  select names.name, tbl.oid, tbl.relrowsecurity, tbl.relforcerowsecurity, tbl.relowner
  from protected_names names
  left join pg_class tbl
    on tbl.oid = to_regclass(format('public.%I', names.name)) and tbl.relkind in ('r', 'p')
),
browser_roles as (
  select oid, rolname from pg_roles where rolname in ('anon', 'authenticated')
),
browser_access as (
  select
    role.rolname,
    tbl.name,
    has_any_column_privilege(role.oid, tbl.oid, 'SELECT') as can_read,
    has_any_column_privilege(role.oid, tbl.oid, 'INSERT')
      or has_any_column_privilege(role.oid, tbl.oid, 'UPDATE')
      or has_table_privilege(role.oid, tbl.oid, 'DELETE, TRUNCATE') as can_write
  from protected_tables tbl cross join browser_roles role
  where tbl.oid is not null
),
direct_public_grants as (
  select role.rolname, tbl.relname, array_agg(distinct acl.privilege_type order by acl.privilege_type) as privileges
  from pg_class tbl
  cross join lateral aclexplode(tbl.relacl) acl
  join browser_roles role on role.oid = acl.grantee
  where tbl.relnamespace = to_regnamespace('public') and tbl.relkind in ('r', 'p', 'v', 'm', 'f')
  group by role.rolname, tbl.relname
)
select jsonb_pretty(jsonb_build_object(
  'schemaVersion', 'open-evals-workspace-db-inspection-v1',
  'currentRole', (
    select jsonb_build_object(
      'superuser', rolsuper,
      'bypassRls', rolbypassrls,
      'canCreateInPublic', has_schema_privilege(oid, to_regnamespace('public'), 'CREATE')
    )
    from pg_roles where rolname = current_user
  ),
  'browserRoles', coalesce((select jsonb_agg(rolname order by rolname) from browser_roles), '[]'::jsonb),
  'protectedTables', (
    select jsonb_agg(jsonb_build_object(
      'name', name,
      'exists', oid is not null,
      'rlsEnabled', relrowsecurity,
      'rlsForced', relforcerowsecurity,
      'currentRoleInheritsOwner', pg_has_role(relowner, 'USAGE'),
      'currentRoleHasSelect', has_table_privilege(oid, 'SELECT'),
      'currentRoleHasFullDml', has_table_privilege(oid, 'INSERT')
        and has_table_privilege(oid, 'UPDATE')
        and has_table_privilege(oid, 'DELETE')
    ) order by name)
    from protected_tables
  ),
  'browserPrivileges', coalesce((
    select jsonb_agg(jsonb_build_object(
      'role', rolname,
      'table', name,
      'hasReadGrant', can_read,
      'hasWriteGrant', can_write
    ) order by rolname, name)
    from browser_access
    where can_read or can_write
  ), '[]'::jsonb),
  'directPublicBrowserTableGrants', coalesce((
    select jsonb_agg(jsonb_build_object(
      'role', rolname,
      'table', relname,
      'privileges', privileges
    ) order by rolname, relname)
    from direct_public_grants
  ), '[]'::jsonb)
));

rollback;
