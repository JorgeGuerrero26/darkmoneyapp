-- La recreación de la vista en 202609110001 perdió el modo invocador.
-- Aplicar la RLS de las tablas base incluso sin filtro de workspace en el cliente.
set local lock_timeout = '3s';
alter view public.v_budget_progress set (security_invoker = true);
revoke all privileges on public.v_budget_progress from public, anon;
grant select on public.v_budget_progress to authenticated, service_role;
