import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { configureReconciliation, configureHistory, pgListener, httpTransport } from "./http-control.mjs";
import { server } from "../server.mjs";

test("set-based PGlite SELECT policies preserve membership, isolation and revocation",async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const a=randomUUID(),b=randomUUID(),both=randomUUID(),outsider=randomUUID();
  for(const [ws,uid] of [[1,a],[2,b],[1,both],[2,both]]) await pg.addMember(ws,uid);
  await pg.admin.exec(`insert into subscriptions(workspace_id) values(1),(2);
    insert into subscription_occurrences(subscription_id,due_date,expected_amount)
    select 1+(i%2),date '2025-01-01'+i,19.29 from generate_series(1,1000)i;
    insert into movements(workspace_id,movement_type,occurred_at)
    select 1+(i%2),'expense',now() from generate_series(1,1000)i;`);
  const read=uid=>pg.asUser(uid,async()=> (await pg.db.query(`
    select array(select id::int from movements order by id) movements,
      array(select id::int from subscription_occurrences order by id) payments`)).rows[0]);
  const pending=[a,b,both,outsider];
  const before=[];
  for(const uid of pending) before.push(await read(uid));
  await configureReconciliation(pg);
  for(const [i,uid] of pending.entries()) {
    const actual=await read(uid);
    assert.deepEqual(actual,before[i]);
    assert.equal(actual.movements.length,[500,500,1000,0][i]);
    assert.deepEqual(actual.movements,actual.payments);
  }
  await pg.admin.exec("update subscriptions set workspace_id=2 where id=1");
  assert.deepEqual((await read(a)).payments,[]);
  assert.equal((await read(b)).payments.length,1000);
  await pg.admin.query("delete from workspace_members where user_id=$1",[a]);
  assert.deepEqual(await read(a),{movements:[],payments:[]});
  await assert.rejects(pg.transportFor(a).liveIds(1,["movements"]),{code:"42501"});
  await assert.rejects(pg.transportFor(a).pullSubscriptionOccurrences(1,{since:null,after_id:0},100),{code:"42501"});
});

test("both HTTP adapters reconcile the exact scoped ID sets with old and new clients",async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const user=randomUUID(), auth="Bearer "+randomUUID();
  const d=await server({historyDeltas:true,verify:h=>h===auth?user:null});
  t.after(d.close);
  for(const db of [pg,d]) await db.addMember(1,user);
  const tx=pg.transportFor(user);
  await configureHistory(pg,user,tx,true,true);
  await configureReconciliation(pg);
  const {rows:[rpc]}=await pg.admin.query(`select proconfig from pg_proc
    where oid='public.pull_changes_delta(bigint,jsonb,text[],integer,boolean)'::regprocedure`);
  assert.ok(rpc.proconfig.includes("plan_cache_mode=force_custom_plan"));
  assert.equal((await pg.admin.query("show plan_cache_mode")).rows[0].plan_cache_mode,"auto");
  const pgOrigin=await pgListener(t,tx,auth);
  await pg.admin.exec(`insert into subscriptions(workspace_id) values(1),(2);
    insert into movements(workspace_id,movement_type,occurred_at)
      select case when i in(3,78) then 2 else 1 end,'expense',now() from generate_series(1,500)i;
    insert into subscription_occurrences(subscription_id,due_date,expected_amount)
      select case when i in(3,78) then 2 else 1 end,date '2025-01-01'+i,19.29 from generate_series(1,500)i;`);
  await d.db.prepare(`insert into subscriptions(workspace_id,name,amount,frequency,next_due_date)
    values(1,'fixture','19.29','monthly','2025-01-01'),(2,'other','99.99','monthly','2025-01-01')`).run();
  const seq="with recursive seq(i) as (select 1 union all select i+1 from seq where i<500) ";
  await d.db.prepare(seq+`insert into movements(workspace_id,movement_type,occurred_at)
    select case when i in(3,78) then 2 else 1 end,'expense','2025-01-01T00:00:00Z' from seq`).run();
  await d.db.prepare(seq+`insert into subscription_occurrences(subscription_id,due_date,expected_amount)
    select case when i in(3,78) then 2 else 1 end,date('2025-01-01','+'||i||' days'),'19.29' from seq`).run();
  const ids=Array.from({length:500},(_,i)=>i+1).filter(i=>i!==3&&i!==78);
  const clients=[];
  for (const origin of [pgOrigin,d.origin]) for(const idRanges of [false,true]) {
    const metrics=[];
    const tr=httpTransport(origin,auth,metrics,{historyDeltas:true,idRanges});
    clients.push(tr);
    const expected=idRanges ? 3 : undefined;
    const cursor={since:"2040-01-01T00:00:00Z",after_id:0};
    assert.deepEqual((await tr.liveIds(1,["movements"])).movements,ids);
    assert.equal(metrics.at(-1).ranges,expected);
    const nested=await tr.pullSubscriptionOccurrences(1,cursor,50);
    assert.deepEqual(nested.live_ids,ids);
    assert.equal(metrics.at(-1).ranges,expected);
    const result=await tr.pullChanges(1,{subscription_occurrences:cursor},["accounts"],100);
    assert.deepEqual(result.subscription_history.live_ids,ids);
    assert.equal(metrics.at(-1).ranges,expected);
    await assert.rejects(tr.liveIds(2,["movements"]),/403/);
  }
  await pg.admin.exec("delete from workspace_members");
  await d.db.prepare("delete from workspace_members").run();
  for(const tr of clients) {
    await assert.rejects(tr.liveIds(1,["movements"]),/403/);
    await assert.rejects(tr.pullChanges(1,{},["accounts"],100),/403/);
  }
});

test("D1 blocks keep empty membership, exact bucket boundaries, version reuse and revoked access distinct",async t=>{
  const user=randomUUID(), auth="Bearer "+randomUUID();
  const d=await server({historyDeltas:true,verify:h=>h===auth?user:null});
  t.after(d.close);
  await d.addMember(1,user);
  const tr=httpTransport(d.origin,auth,[],{historyDeltas:true,idRanges:true});
  const cursor={since:"2040-01-01T00:00:00Z",after_id:0};
  const page=()=>tr.pullSubscriptionOccurrences(1,cursor,50);
  const direct=async()=> (await tr.liveIds(1,["movements"])).movements;
  assert.deepEqual(await direct(),[]);
  assert.deepEqual((await page()).live_ids,[]);
  await d.db.prepare(`insert into subscriptions(workspace_id,name,amount,frequency,next_due_date)
    values(1,'fixture','19.29','monthly','2025-01-01'),(1,'empty','22.99','monthly','2025-01-01')`).run();
  const ids=[1,16383,16384,16385,32768,262144,262145,2**40+1,Number.MAX_SAFE_INTEGER];
  for(const [i,id] of ids.entries()){
    await d.db.prepare("insert into movements(id,workspace_id,movement_type,occurred_at) values(?,1,'expense','2025-01-01T00:00:00Z')").bind(id).run();
    await d.db.prepare("insert into subscription_occurrences(id,subscription_id,due_date,expected_amount) values(?,1,?,'19.29')")
      .bind(id,"2025-01-0"+(i+1)).run();
  }
  assert.deepEqual(await direct(),ids);
  assert.deepEqual((await page()).live_ids,ids);
  const pull=token=>tr.pullChanges(1,{subscription_occurrences:cursor},["accounts"],100,token);
  const full=await pull(null);
  assert.deepEqual(full.subscription_history.live_ids,ids);
  assert.ok(full.history_token);
  assert.equal((await pull(full.history_token)).history_unchanged,true);
  await d.db.prepare("delete from workspace_members").run();
  for(const request of [direct,page,()=>pull(full.history_token)]) await assert.rejects(request(),/403/);
});
