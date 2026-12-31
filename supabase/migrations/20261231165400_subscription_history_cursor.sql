-- Piloto local. Una edición que conserva la marca anterior es invisible para el
-- cursor (updated_at,id). Respetar la marca del servidor cuando ya avanzó.
-- No cambia el vencimiento, el pago, la fecha de creación ni el importe.
create function private.advance_subscription_history_cursor() returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  new.updated_at := greatest(clock_timestamp(),old.updated_at + interval '1 microsecond');
  return new;
end;
$$;
revoke all on function private.advance_subscription_history_cursor() from public,anon,authenticated;

-- Tras los disparadores habituales de updated_at, también si el servidor usa now()
-- y hay varias ediciones en la misma transacción.
create trigger zz_sync_subscription_history_cursor
  before update on public.subscription_occurrences
  for each row when (new.updated_at <= old.updated_at and to_jsonb(new) is distinct from to_jsonb(old))
  execute function private.advance_subscription_history_cursor();
