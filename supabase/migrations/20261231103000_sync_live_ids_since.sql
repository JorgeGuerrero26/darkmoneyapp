-- Candidato local. Los clientes antiguos siguen llamando a sync_live_ids.
-- Solo cambia esta marca si un ID puede desaparecer de la vista de un miembro.
create table public.sync_movement_versions (
  workspace_id bigint primary key,
  version uuid not null default gen_random_uuid()
);
alter table public.sync_movement_versions enable row level security;
revoke all on public.sync_movement_versions from public, anon, authenticated;
grant select on public.sync_movement_versions to authenticated;
create policy sync_movement_versions_read on public.sync_movement_versions
  for select to authenticated using (public.is_workspace_member(workspace_id));

-- Función interna sin parámetros ni permiso de ejecución desde la API.
create schema if not exists private;
create function private.invalidate_movement_ids() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'TRUNCATE' then
    update public.sync_movement_versions set version = gen_random_uuid();
    return null;
  end if;
  if tg_op <> 'INSERT' then
    update public.sync_movement_versions set version = gen_random_uuid()
      where workspace_id = old.workspace_id;
  end if;
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and new.workspace_id is distinct from old.workspace_id) then
    insert into public.sync_movement_versions(workspace_id) values (new.workspace_id)
      on conflict (workspace_id) do update set version = excluded.version;
  end if;
  return null;
end;
$$;
revoke all on function private.invalidate_movement_ids() from public, anon, authenticated;

create trigger sync_movement_id_removed after delete or update of id,workspace_id on public.movements
  for each row execute function private.invalidate_movement_ids();
create trigger sync_member_visibility_changed after insert or update or delete on public.workspace_members
  for each row execute function private.invalidate_movement_ids();
create trigger sync_movements_truncated after truncate on public.movements
  for each statement execute function private.invalidate_movement_ids();
create trigger sync_members_truncated after truncate on public.workspace_members
  for each statement execute function private.invalidate_movement_ids();

insert into public.sync_movement_versions(workspace_id)
  select distinct workspace_id from public.workspace_members where workspace_id is not null
  on conflict (workspace_id) do nothing;

-- Una misma instantánea para permisos, versión y listas. La marca no concede acceso.
create function public.sync_live_ids_since(
  p_workspace_id bigint, p_tables text[], p_movement_token text default null
) returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_token text;
  v_skip boolean := false;
  v_result jsonb;
begin
  if v_user is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if public.is_workspace_member(p_workspace_id) is not true then
    raise exception 'not a workspace member' using errcode = '42501';
  end if;
  if 'movements' = any(p_tables) then
    select encode(sha256(convert_to(v_user::text || ':' || workspace_id::text || ':' || version::text,'UTF8')),'hex')
      into v_token from public.sync_movement_versions where workspace_id = p_workspace_id;
    v_skip := v_token is not null and p_movement_token is not null and v_token = p_movement_token;
  end if;
  v_result := public.sync_live_ids(p_workspace_id,
    case when v_skip then array_remove(p_tables,'movements') else p_tables end);
  return v_result || jsonb_build_object('movement_token',v_token, 'movements_unchanged',v_skip);
end;
$$;
revoke all on function public.sync_live_ids_since(bigint,text[],text) from public, anon;
grant execute on function public.sync_live_ids_since(bigint,text[],text) to authenticated;
