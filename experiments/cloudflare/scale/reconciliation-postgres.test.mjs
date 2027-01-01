import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

// Count actual membership function calls in PostgreSQL, independently of
// PGlite latency and HTTP. Use a disposable database without network or mounts.
test("PostgreSQL 16 returns exact IDs with less per-row permission work",async t=>{
  const invoke=(args,input)=>execFileSync("docker",args,{
    encoding:"utf8",timeout:60000,windowsHide:true,stdio:["pipe","pipe","pipe"],input,
  }).trim();
  const endpoint=process.env.DOCKER_HOST || invoke(["context","inspect","--format","{{.Endpoints.docker.Host}}"]);
  assert.match(endpoint,/^(npipe:|unix:\/\/)/,"local Docker only");
  const db=invoke(["run","-d","--pull=never","--network=none","--log-driver=none",
    "--tmpfs","/var/lib/postgresql/data","-e","POSTGRES_PASSWORD="+randomUUID(),"postgres:16-alpine"]);
  t.after(()=>invoke(["rm","-fv",db]));
  const sql=source=>invoke(["exec","-i",db,"psql","-XqAt","-U","postgres","-v","ON_ERROR_STOP=1"],source);
  for (let i=0;i<90;i++) {
    try { invoke(["exec",db,"pg_isready","-h","127.0.0.1"]); break; }
    catch { await sleep(250); }
  }
  const uid=randomUUID();
  // Only columns referenced by the fixture's two SELECT policies.
  sql(`create role authenticated nologin;
    create schema auth;
    grant usage on schema auth to authenticated;
    create function auth.uid() returns uuid language sql stable as $$
      select current_setting('request.jwt.claim.sub')::uuid $$;
    create table workspace_members(workspace_id bigint,user_id uuid);
    create function is_workspace_member(ws_id bigint) returns boolean language sql stable
      security definer set search_path=public as $$
        select exists(select 1 from workspace_members m where m.workspace_id=ws_id and m.user_id=auth.uid()) $$;
    insert into workspace_members values(1,'${uid}'),(2,'${randomUUID()}');
    create table movements(id bigint primary key,workspace_id bigint not null);
    create table subscriptions(id bigint primary key,workspace_id bigint not null);
    create table subscription_occurrences(id bigint primary key,subscription_id bigint not null);
    insert into movements select i,case when i in (5,42) then 2 else 1 end from generate_series(1,100000)i;
    insert into subscriptions select i,case when i=101 then 2 else 1 end from generate_series(1,101)i;
    insert into subscription_occurrences select i,case when i in (3,78) then 101 else 1+(i-1)%100 end from generate_series(1,10000)i;
    alter table movements enable row level security;
    alter table subscriptions enable row level security;
    alter table subscription_occurrences enable row level security;
    create policy movements_sel on movements for select to authenticated using (is_workspace_member(workspace_id));
    create policy subscriptions_sel on subscriptions for select to authenticated using (is_workspace_member(workspace_id));
    create policy sub_occ_sel on subscription_occurrences for select to authenticated using (
      exists(select 1 from subscriptions s where s.id=subscription_id and is_workspace_member(s.workspace_id)));
    grant select on workspace_members,movements,subscriptions,subscription_occurrences to authenticated;
    analyze;`);
  const read=()=>{
    const [moves,payments,calls]=sql(`begin;
      set local track_functions='all';
      set local request.jwt.claim.sub='${uid}';
      set local role authenticated;
      select jsonb_agg(id order by id)=to_jsonb(array(select i from generate_series(1,100000)i where i not in (5,42) order by i))
        from movements where workspace_id=1;
      select jsonb_agg(id order by id)=to_jsonb(array(select i from generate_series(1,10000)i where i not in (3,78) order by i))
        from subscription_occurrences;
      reset role;
      select calls from pg_stat_xact_user_functions where funcid='public.is_workspace_member(bigint)'::regprocedure;
      commit;`).split(/\r?\n/);
    assert.equal(moves,"t");
    assert.equal(payments,"t");
    assert.ok(Number(calls)>0);
    return Number(calls);
  };
  const before=read();
  sql(await readFile(new URL("../phase-b/reconcile-policies.sql",import.meta.url),"utf8"));
  const after=read();
  t.diagnostic(JSON.stringify({before,after}));
  assert.ok(after<before);
  sql("delete from workspace_members");
  assert.equal(sql(`set request.jwt.claim.sub='${uid}'; set role authenticated;
    select (select count(*) from movements)+(select count(*) from subscription_occurrences)`),"0");
});
