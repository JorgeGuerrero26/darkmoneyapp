-- PGlite lab only. Loaded after the existing versioned history control.
-- One bounded journal per membership. The application role can only read its own.
create table public.lab_payment_versions (
  workspace_id bigint not null,
  user_id uuid not null,
  version text not null default encode(sha256(uuid_send(gen_random_uuid())), 'hex'),
  recent jsonb not null default '[]' check (jsonb_array_length(recent) <= 16),
  primary key (workspace_id,user_id)
);
alter table public.lab_payment_versions enable row level security;
revoke all on public.lab_payment_versions from public, anon, authenticated;
grant select on public.lab_payment_versions to authenticated;
create policy lab_payment_self on public.lab_payment_versions for select to authenticated
  using (user_id=auth.uid() and public.is_workspace_member(workspace_id));

insert into public.lab_payment_versions(workspace_id,user_id)
  select distinct workspace_id,user_id from public.workspace_members;

create function private.lab_track_payment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  parents bigint[];
  spaces bigint[];
  payment bigint;
begin
  if tg_op='TRUNCATE' then
    if tg_table_name='workspace_members' then
      delete from public.lab_payment_versions;
    else
      update public.lab_payment_versions set recent='[]', version=default;
    end if;
    return null;
  end if;
  if tg_table_name='workspace_members' then
    if tg_op<>'INSERT' then
      delete from public.lab_payment_versions where workspace_id=old.workspace_id and user_id=old.user_id;
    end if;
    if tg_op<>'DELETE' then
      insert into public.lab_payment_versions(workspace_id,user_id) values(new.workspace_id,new.user_id)
        on conflict (workspace_id,user_id) do update set recent='[]',version=default;
    end if;
    return null;
  end if;

  if tg_table_name='subscriptions' then
    if tg_op='UPDATE' and old.id=new.id and old.workspace_id=new.workspace_id then return null; end if;
    spaces := array[old.workspace_id,new.workspace_id];
  else
    parents := array[old.subscription_id,new.subscription_id];
    select array_agg(distinct workspace_id) into spaces from public.subscriptions where id=any(parents);
    if tg_op<>'UPDATE' or (old.id=new.id and old.subscription_id=new.subscription_id) then
      payment := coalesce(new.id,old.id);
    end if;
  end if;

  -- An UPDATE locks the current member state. Each event records the immediately
  -- preceding version, including for multiple changes in one transaction.
  update public.lab_payment_versions
    set recent=case when payment is null then '[]'::jsonb
        else (case when jsonb_array_length(recent)=16 then recent - 0 else recent end)
          || jsonb_build_array(jsonb_build_object('base',version,'id',payment)) end,
        version=default
    where workspace_id=any(spaces);
  return null;
end;
$$;
revoke all on function private.lab_track_payment() from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array['workspace_members','subscriptions','subscription_occurrences'] loop
    execute format('create trigger lab_track_payment after insert or update or delete on public.%I
      for each row execute function private.lab_track_payment()',t);
    execute format('create trigger lab_reset_payments after truncate on public.%I
      for each statement execute function private.lab_track_payment()',t);
  end loop;
end;
$$;

create function public.lab_pull_payment_changes(
  ws bigint, cursors jsonb, tables text[], n integer, proof text
) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  changes jsonb;
  marker text;
  events jsonb;
  start_at bigint;
  delta jsonb;
  page jsonb;
begin
  -- The direct read enforces auth.uid() and active membership on every request.
  changes := public.pull_changes_delta(ws,cursors,tables,n,false);
  if exists (select 1 from jsonb_each(changes->'tables') t where (t.value->>'has_more')::boolean) then
    return changes;
  end if;
  select version,recent into marker,events from public.lab_payment_versions
    where workspace_id=ws and user_id=auth.uid();
  if marker is null then raise exception 'membership missing' using errcode='42501'; end if;
  if proof is not null and nullif(cursors #>> '{subscription_occurrences,since}','') is not null then
    if proof=marker then
      return changes || jsonb_build_object('history_token',marker,'history_unchanged',true);
    end if;
    select ord into start_at from jsonb_array_elements(events) with ordinality e(item,ord)
      where item->>'base'=proof;
    if start_at is not null and n>=16 then
      with ids as (
        select distinct (item->>'id')::bigint as id
          from jsonb_array_elements(events) with ordinality e(item,ord) where ord>=start_at
      )
      select jsonb_build_object('base',proof,'workspace_id',ws,'ids',jsonb_agg(i.id order by i.id),
        'rows',coalesce(jsonb_agg(to_jsonb(p)||jsonb_build_object('workspace_id',ws,
          'expected_amount',p.expected_amount::text) order by i.id) filter(where p.id is not null),'[]'),
        'deleted',coalesce(jsonb_agg(i.id order by i.id) filter(where p.id is null),'[]'))
        into delta from ids i
        -- One unique lookup per ID, even immediately after a bulk import before ANALYZE.
        left join lateral (
          select o.* from public.subscription_occurrences o
          where o.id=i.id and exists (
            select 1 from public.subscriptions s where s.id=o.subscription_id and s.workspace_id=ws)
          limit 1
        ) p on true;
      return changes || jsonb_build_object('history_token',marker,'history_unchanged',false,'history_delta',delta);
    end if;
  end if;
  page := public.pull_subscription_occurrences(ws,cursors->'subscription_occurrences',n);
  return changes || jsonb_build_object('history_token',case when (page->>'has_more')::boolean then null else marker end,
    'history_unchanged',false,'subscription_history',page);
end;
$$;
revoke all on function public.lab_pull_payment_changes(bigint,jsonb,text[],integer,text) from public,anon;
grant execute on function public.lab_pull_payment_changes(bigint,jsonb,text[],integer,text) to authenticated;
