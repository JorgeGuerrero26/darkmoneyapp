-- Aditiva. Los clientes anteriores siguen usando reserve_ids.
-- Cada bloque pasa por la comprobación existente de identidad, membresía, tabla y secuencia.
create or replace function public.reserve_id_blocks(p_workspace_id bigint, p_counts jsonb)
returns jsonb
language plpgsql volatile security invoker
set search_path = ''
as $$
declare
  item record;
  blocks jsonb := '{}'::jsonb;
begin
  if jsonb_typeof(p_counts) is distinct from 'object' or p_counts = '{}'::jsonb
     or pg_column_size(p_counts) > 4096 then
    raise exception 'invalid reservation' using errcode = '22023';
  end if;
  if (select count(*) from jsonb_object_keys(p_counts)) > 14 or exists (
    select 1 from jsonb_each(p_counts) e
    where jsonb_typeof(e.value) <> 'number' or e.value::text !~ '^([1-9][0-9]?|1[0-9]{2}|200)$'
  ) then
    raise exception 'invalid block count' using errcode = '22023';
  end if;
  for item in select * from jsonb_each_text(p_counts) order by key loop
    blocks := blocks || jsonb_build_object(item.key,
      public.reserve_ids(p_workspace_id, item.key, item.value::integer));
  end loop;
  return blocks;
end;
$$;
revoke all on function public.reserve_id_blocks(bigint,jsonb) from public, anon;
grant execute on function public.reserve_id_blocks(bigint,jsonb) to authenticated;
