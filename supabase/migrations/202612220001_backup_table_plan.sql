-- How the weekly backup should page through each public table (22 Dec 2026). It used to assume every table has id and
-- created_at; about 50 don't, so it failed on the first one and retried all week.
--   key:     the single-column primary key to page by (null when there isn't one)
--   sort:    what to order by when there is no such key: the composite key's columns, else id, else nothing
--   created: the table has a created_at that is never null, so rows added after the backup started can be left out
create function public.backup_table_plan() returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('table',t.name,'key',case when cardinality(t.pk)=1 then t.pk[1] end,
      'sort',case when cardinality(t.pk)>0 then to_jsonb(t.pk) when t.has_id then '["id"]'::jsonb else '[]'::jsonb end,
      'created',t.has_created) order by t.name),'[]'::jsonb)
  from (
    select c.relname::text as name,
      coalesce((select array_agg(a.attname::text order by array_position(i.indkey::smallint[],a.attnum)) from pg_catalog.pg_index i
        join pg_catalog.pg_attribute a on a.attrelid=i.indrelid and a.attnum=any(i.indkey::smallint[])
        where i.indrelid=c.oid and i.indisprimary),'{}'::text[]) as pk,
      exists(select 1 from pg_catalog.pg_attribute a where a.attrelid=c.oid and a.attname='id' and not a.attisdropped) as has_id,
      exists(select 1 from pg_catalog.pg_attribute a where a.attrelid=c.oid and a.attname='created_at' and a.attnotnull and not a.attisdropped) as has_created
    from pg_catalog.pg_class c where c.relnamespace='public'::regnamespace and c.relkind in ('r','p') and not c.relispartition
  ) t where public.is_service()
$$;
revoke all on function public.backup_table_plan() from public,anon,authenticated;
grant execute on function public.backup_table_plan() to service_role;
