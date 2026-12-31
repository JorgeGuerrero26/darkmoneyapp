-- Piloto local, aditivo. Conserva pull_changes como referencia y para los clientes anteriores.
create function public.pull_changes_delta(
  p_workspace_id bigint,
  p_cursors jsonb default '{}'::jsonb,
  p_tables text[] default null,
  p_limit integer default 1000,
  p_with_history boolean default false
) returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_table text;
  v_changed boolean;
  v_since timestamptz;
  v_after bigint;
  v_floor timestamptz := now() - interval '2 minutes';
  v_pending text[] := array[]::text[];
  v_empty jsonb := '{}'::jsonb;
  v_result jsonb;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;
  if public.is_workspace_member(p_workspace_id) is not true then
    raise exception 'not a workspace member' using errcode = '42501';
  end if;

  -- Al hidratar desde cero todas las tablas necesitan la consulta original.
  if p_cursors is null or p_cursors = '{}'::jsonb then
    return public.pull_changes(p_workspace_id,p_cursors,p_tables,p_limit);
  end if;
  for v_table in
    select table_name from public.sync_tables
    where p_tables is null or table_name = any (p_tables)
    order by table_name
  loop
    v_since := nullif(p_cursors #>> array[v_table,'since'],'')::timestamptz;
    v_after := coalesce(nullif(p_cursors #>> array[v_table,'after_id'],'')::bigint,0);

    -- Consultas estáticas con el mismo filtro, cursor compuesto y RLS que pull_changes.
    -- Para una tabla nueva o un cursor inicial, delegar siempre la lectura completa.
    if v_since is null then
      v_pending := array_append(v_pending,v_table);
      continue;
    end if;
    case v_table
      when 'accounts' then v_changed := exists (
        select 1 from public.accounts where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'budgets' then v_changed := exists (
        select 1 from public.budgets where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'categories' then v_changed := exists (
        select 1 from public.categories where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'counterparties' then v_changed := exists (
        select 1 from public.counterparties where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'counterparty_roles' then v_changed := exists (
        select 1 from public.counterparty_roles where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'movement_templates' then v_changed := exists (
        select 1 from public.movement_templates where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'movements' then v_changed := exists (
        select 1 from public.movements where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'obligations' then v_changed := exists (
        select 1 from public.obligations where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'recurring_income' then v_changed := exists (
        select 1 from public.recurring_income where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'recurring_income_occurrences' then v_changed := exists (
        select 1 from public.recurring_income_occurrences where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'spend_types' then v_changed := exists (
        select 1 from public.spend_types where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'subscriptions' then v_changed := exists (
        select 1 from public.subscriptions where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      when 'workspace_financial_goals' then v_changed := exists (
        select 1 from public.workspace_financial_goals where workspace_id = p_workspace_id and (updated_at,id) > (v_since,v_after));
      else v_changed := true;
    end case;
    if v_changed then
      v_pending := array_append(v_pending,v_table);
    else
      -- Reproducir exactamente el cursor de una página final sin filas.
      if v_since < v_floor then
        v_since := v_floor;
        v_after := 0;
      end if;
      v_empty := v_empty || jsonb_build_object(v_table,jsonb_build_object(
        'rows','[]'::jsonb, 'has_more',false,
        'next',jsonb_build_object('since',v_since,'after_id',v_after)));
    end if;
  end loop;

  if cardinality(v_pending) = 0 then
    v_result := jsonb_build_object('server_time',now(),'tables',v_empty);
  else
    -- La función existente conserva el límite, la paginación y los importes de cuatro decimales.
    v_result := public.pull_changes(p_workspace_id,p_cursors,v_pending,p_limit);
    v_result := jsonb_set(v_result,'{tables}',(v_result->'tables') || v_empty);
  end if;

  -- Solo al terminar la descarga incremental. Las páginas siguientes del historial
  -- siguen usando el RPC del hijo, sin guardar respuestas entre sesiones.
  if p_with_history and nullif(p_cursors #>> '{subscription_occurrences,since}','') is not null
     and not exists (select 1 from jsonb_each(v_result->'tables') t where (t.value->>'has_more')::boolean)
  then
    v_result := v_result || jsonb_build_object('subscription_history',
      public.pull_subscription_occurrences(p_workspace_id,p_cursors->'subscription_occurrences',p_limit));
  end if;
  return v_result;
end;
$$;

revoke all on function public.pull_changes_delta(bigint,jsonb,text[],integer,boolean) from public, anon;
grant execute on function public.pull_changes_delta(bigint,jsonb,text[],integer,boolean) to authenticated;
