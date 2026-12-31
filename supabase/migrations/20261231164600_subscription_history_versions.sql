-- Piloto aditivo. Una marca por suscripción con pagos, sin copiar pagos ni importes.
create table public.sync_subscription_versions (
  subscription_id bigint primary key references public.subscriptions(id) on update cascade on delete cascade,
  version uuid not null default gen_random_uuid()
);
alter table public.sync_subscription_versions enable row level security;
revoke all on public.sync_subscription_versions from public,anon,authenticated;
grant select on public.sync_subscription_versions to authenticated;
create policy sync_subscription_versions_read on public.sync_subscription_versions
  for select to authenticated using (exists (
    select 1 from public.subscriptions s where s.id = subscription_id
      and public.is_workspace_member(s.workspace_id)
  ));

-- Las tablas de transición permiten invalidar cada padre una sola vez por sentencia.
-- Al borrar el padre en cascada también se borra la marca por la clave foránea.
create schema if not exists private;
create function private.invalidate_subscription_history() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'TRUNCATE' then
    update public.sync_subscription_versions set version = gen_random_uuid();
  elsif tg_op = 'UPDATE' then
    insert into public.sync_subscription_versions(subscription_id)
      select s.id from public.subscriptions s join (
        select subscription_id from previous_rows union select subscription_id from affected_rows
      ) changed on changed.subscription_id = s.id order by s.id
    on conflict (subscription_id) do update set version = excluded.version;
  else
    insert into public.sync_subscription_versions(subscription_id)
      select distinct s.id from public.subscriptions s
        join affected_rows r on r.subscription_id = s.id order by s.id
    on conflict (subscription_id) do update set version = excluded.version;
  end if;
  return null;
end;
$$;
revoke all on function private.invalidate_subscription_history() from public,anon,authenticated;

create trigger history_version_insert after insert on public.subscription_occurrences
  referencing new table as affected_rows for each statement execute function private.invalidate_subscription_history();
create trigger history_version_update after update on public.subscription_occurrences
  referencing old table as previous_rows new table as affected_rows
  for each statement execute function private.invalidate_subscription_history();
create trigger history_version_delete after delete on public.subscription_occurrences
  referencing old table as affected_rows for each statement execute function private.invalidate_subscription_history();
create trigger history_version_truncate after truncate on public.subscription_occurrences
  for each statement execute function private.invalidate_subscription_history();

insert into public.sync_subscription_versions(subscription_id)
  select distinct subscription_id from public.subscription_occurrences
  on conflict (subscription_id) do nothing;

-- Se conserva el RPC anterior. Los datos directos, el permiso, las marcas y el historial
-- se leen con la misma instantánea y los permisos de la sesión.
create function public.pull_changes_with_history(
  p_workspace_id bigint, p_cursors jsonb, p_tables text[], p_limit integer,
  p_history_token text default null
) returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_result jsonb;
  v_history jsonb;
  v_user uuid := auth.uid();
  v_token text;
begin
  -- Esta función verifica sesión y membresía incluso cuando no hay tablas solicitadas.
  v_result := public.pull_changes_delta(p_workspace_id,p_cursors,p_tables,p_limit,false);
  if exists (select 1 from jsonb_each(v_result->'tables') t where (t.value->>'has_more')::boolean) then
    return v_result;
  end if;

  -- Se cotejan los padres visibles, incluso los que aún no tienen pagos.
  select encode(sha256(convert_to(v_user::text || ':' || p_workspace_id::text || ':' ||
    coalesce(string_agg(s.id::text || ':' || coalesce(v.version::text,'-'),',' order by s.id),''),'UTF8')),'hex')
    into v_token
    from public.subscriptions s
      left join public.sync_subscription_versions v on v.subscription_id = s.id
    where s.workspace_id = p_workspace_id;

  if p_history_token = v_token and nullif(p_cursors #>> '{subscription_occurrences,since}','') is not null then
    return v_result || jsonb_build_object('history_token',v_token,'history_unchanged',true);
  end if;

  v_history := public.pull_subscription_occurrences(p_workspace_id,p_cursors->'subscription_occurrences',p_limit);
  return v_result || jsonb_build_object('subscription_history',v_history,
    'history_token',case when (v_history->>'has_more')::boolean then null else v_token end,
    'history_unchanged',false);
end;
$$;
revoke all on function public.pull_changes_with_history(bigint,jsonb,text[],integer,text) from public,anon;
grant execute on function public.pull_changes_with_history(bigint,jsonb,text[],integer,text) to authenticated;
