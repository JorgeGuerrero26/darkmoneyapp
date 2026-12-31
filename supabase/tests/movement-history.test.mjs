import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = name => readFile(new URL("../migrations/" + name,import.meta.url),"utf8");
const indexes = await migration("20261230142000_movement_history_indexes.sql");

test("planes de historial y divisiones con dos espacios, RLS y saldo exacto", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const rls = await migration("202606100001_base_schema_rls.sql");
  const member = rls.match(/create or replace function public\.is_workspace_member[\s\S]+?\$\$;/i)[0];
  await db.exec(`
    create role authenticated;
    create schema auth;
    create function auth.uid() returns text language sql stable as
      $$select current_setting('request.jwt.claim.sub', true)$$;
    create table workspace_members(workspace_id bigint,user_id text,primary key(workspace_id,user_id));
    insert into workspace_members values(1,'a'),(2,'b');
    ${member}
    create table movements (
      id bigint primary key, workspace_id bigint, created_by_user_id text, metadata jsonb, category_id bigint,
      subscription_id bigint,counterparty_id bigint,movement_type text,status text,occurred_at timestamptz,
      source_amount numeric(18,2),destination_amount numeric,source_account_id bigint,destination_account_id bigint, updated_at timestamptz default now());
    create index movements_ws_updated_idx on movements(workspace_id,updated_at,id);
    insert into movements
      select n,ws,'fixture',jsonb_build_object('note',repeat('x',180)) ||
        case when n % 500 in (0,1) then jsonb_build_object('split_group','group-'||(n/500)) else '{}'::jsonb end,
        2,case when n%500=0 then 1 end,null,'expense',case when n%500=1 then 'void' else 'posted' end,
        timestamptz '2026-12-01T04:00:00Z' - (n/3)*interval '1 minute',
        (n%37+1)::numeric/100,null,1,null
      from generate_series(1,24000) n cross join lateral (select case when n<=12000 then 1 else 2 end ws) w;
    alter table movements enable row level security;
    create policy movement_read on movements for select to authenticated using (public.is_workspace_member(workspace_id));
    grant select on movements to authenticated;
    set work_mem='256kB';
    analyze movements;
    set role authenticated;
    set request.jwt.claim.sub='a';
  `);
  const history = `select * from movements where workspace_id=1 and status='posted'
    and (category_id is not null or subscription_id is not null or counterparty_id is not null)
    order by occurred_at desc,id desc limit 500 offset 4500`;
  const split = `select * from movements where workspace_id=1 and metadata->>'split_group' in ('group-7','group-14') order by id`;
  const results = async query => (await db.query(`select to_jsonb(q)::text as exact from (${query}) q`)).rows.map(row=>row.exact);
  const balance = async () => (await db.query("select sum(source_amount)::text total,count(*)::int n from movements where status='posted'")).rows[0];
  async function measure(query) {
    const root = (await db.query("explain (analyze,buffers,format json) "+query)).rows[0]["QUERY PLAN"][0].Plan;
    const stats = { nodes:[], rows:0, temp:root["Temp Written Blocks"], reads:root["Shared Hit Blocks"]+root["Shared Read Blocks"], sortKB:0 };
    function visit(node) {
      stats.nodes.push(node["Index Name"] ?? node["Node Type"]);
      if (node["Relation Name"] === "movements") stats.rows += node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0);
      if (node["Sort Space Used"]) stats.sortKB += node["Sort Space Used"];
      for (const child of node.Plans ?? []) visit(child);
    }
    visit(root);
    return stats;
  }
  const initial = await balance();
  assert.equal(initial.n,11976);
  const reference = await Promise.all([results(history),results(split)]);
  assert.equal(reference[0].length,500);
  assert.equal(reference[1].length,4);
  async function sample(query) {
    if (!process.argv.includes("--sample")) return;
    const ms = [];
    await results(query);
    for (let i=0;i<100;i++) {
      const start = performance.now();
      const page = await results(query);
      ms.push(performance.now()-start);
      assert.deepEqual(page,reference[0]);
    }
    ms.sort((a,b) => a-b);
    t.diagnostic(JSON.stringify({n:ms.length,median:(ms[49]+ms[50])/2,p95:ms[94]}));
  }
  const before = [await measure(history),await measure(split)];
  await sample(history);
  await db.exec("reset role");
  await db.exec(indexes);
  await db.exec(indexes);
  await db.exec("analyze movements;set role authenticated");
  const previous = JSON.parse((await results(history.replace("limit 500 offset 4500","limit 1 offset 4499")))[0]);
  const timestamp = "timestamptz '"+previous.occurred_at+"'";
  const cursor = history.replace("order by occurred_at",`and occurred_at<=${timestamp} and
    (occurred_at<${timestamp} or (occurred_at=${timestamp} and id<${previous.id}))
    order by occurred_at`).replace("offset 4500","");
  const after = [await measure(cursor),await measure(split)];
  await sample(cursor);
  t.diagnostic(JSON.stringify({before,after}));
  assert.deepEqual(await balance(),initial);
  assert.deepEqual([await results(cursor),await results(split)],reference);
  assert.ok(after[0].nodes.includes("movements_workspace_history_idx"));
  assert.ok(after[1].nodes.includes("movements_workspace_split_idx"));
  assert.equal(after[0].sortKB,0);
  assert.ok(after[0].rows < before[0].rows && after[1].rows < before[1].rows);
  await db.exec("set request.jwt.claim.sub='b'");
  assert.deepEqual(await results(history),[]);
  assert.deepEqual(await results(split),[]);
  assert.equal((await balance()).n,11976);
  await db.exec("set request.jwt.claim.sub='nobody'");
  assert.equal((await balance()).n,0);
});
