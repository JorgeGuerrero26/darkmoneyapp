-- Candidatos medidos con datos ficticios. Revisar índices equivalentes por columnas
-- antes de aplicar en otro entorno. No cambiar RLS ni los importes de las consultas.
create index if not exists movements_workspace_history_idx
  on public.movements (workspace_id, occurred_at desc, id desc);

-- Se busca también la parte anulada o sin suscripción, por eso no se filtra por estado.
create index if not exists movements_workspace_split_idx
  on public.movements (workspace_id, (metadata ->> 'split_group'), id)
  where (metadata ->> 'split_group') is not null;
