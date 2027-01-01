-- Only for the synthetic PGlite schema in pglite-server.ts. These policy
-- names and the grants on workspace_members are specific to this fixture.
-- Use a set of authorized parents/workspaces for the two high-volume reads.
-- No grants, elevated RPCs or changes to the write policies.
alter policy movements_sel on public.movements using (
  workspace_id in (
    select m.workspace_id from public.workspace_members m
    where m.user_id=(select auth.uid()) and public.is_workspace_member(m.workspace_id)
  )
);
alter policy sub_occ_sel on public.subscription_occurrences using (
  subscription_id in (
    select s.id from public.subscriptions s where public.is_workspace_member(s.workspace_id)
  )
);
