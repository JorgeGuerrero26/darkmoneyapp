import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "tsx/cjs";
import { server } from "../server.mjs";
import { planChanges } from "../read.mjs";
import { direct } from "../columns.mjs";
import { httpTransport } from "./http-control.mjs";

const require = createRequire(import.meta.url);
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal, updateMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { computeAccountBalances } = require("../../../lib/offline/movement-store.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");

const fields = { source_account_id:1, source_amount:1.23, movement_type:"expense",
  status:"posted", occurred_at:"2026-01-01T00:00:00Z" };

async function setup(t,historyVersions=false,historyDeltas=false,idRanges=false,combinedPages=false,singleRead=false) {
  const userId = randomUUID(), auth = "Bearer " + randomUUID();
  const d = await server({historyVersions,historyDeltas,combinedPages,singleRead,verify: h => h === auth ? userId : null});
  t.after(d.close);
  await d.addMember(1,userId);
  await d.db.prepare("INSERT INTO accounts(workspace_id,name) VALUES(1,'fixture'),(2,'private')").run();
  const tx = httpTransport(d.origin,auth,d.metrics,{includeHistory:true,attached:true,historyVersions,historyDeltas,idRanges,compactConfirm:combinedPages});
  const db = createTestDriver();
  t.after(() => db.close());
  const save = key => createMovementLocal(db,{workspaceId:1,userId,fields:{...fields,client_dedupe_key:key}});
  const paths = () => d.metrics.splice(0).map(m=>m.path);
  const check = async (n, amount) => {
    const actual = (await d.db.prepare("SELECT id,source_amount FROM movements WHERE workspace_id=1 ORDER BY id").all()).results;
    const local = await db.all("SELECT id,source_cents FROM movements ORDER BY id");
    assert.equal(actual.length,n);
    assert.deepEqual(actual.map(r=>[r.id,r.source_amount]),local.map(r=>[r.id,(r.source_cents/100).toFixed(2)]));
    assert.equal((await computeAccountBalances(db,1))[0].currentBalance,amount);
    assert.equal(await countOutbox(db),0);
  };
  return { d, tx, db, userId, save, paths, check };
}

test("lost combined response replays a receipt and refreshes the current history", async t => {
  const { d, tx, db, save, paths, check } = await setup(t);
  let now = Date.now(), attempts = 0;
  const engine = new SyncEngine({db,now:()=>now,transport:{...tx, async pushMovementAndPull(...args) {
    const reply = await tx.pushMovementAndPull(...args);
    assert.equal(d.metrics.at(-1).dbCalls,1);
    if (++attempts === 1) throw Error("Network request failed");
    assert.equal(reply.results[0].replayed,true);
    return reply;
  }}});
  assert.equal((await engine.syncNow(1)).error,null);
  await save("once");
  const lost = await engine.syncNow(1);
  assert.equal(lost.retried,1);
  assert.equal(await countOutbox(db),1);
  await d.db.prepare(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'one','1.98','monthly','2026-01-01'),(2,'other','99.99','monthly','2026-01-01')`).run();
  await d.db.prepare(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    VALUES(1,'2026-01-01','1.98'),(2,'2026-01-01','99.99')`).run();
  paths();
  now += 60000;
  const retry = await engine.syncNow(1);
  assert.equal(retry.error,null);
  assert.equal(retry.applied,1);
  assert.deepEqual(paths(),["push_and_pull"]);
  assert.equal((await db.get("SELECT sum(money_cents) n FROM subscription_occurrences")).n,198);
  assert.equal((await d.db.prepare("SELECT version FROM revisions WHERE ws=1").first()).version,1);
  await check(1,-1.23);
});

test("missing delta, changed cursor, following edit and forced repair take the normal path", async t => {
  const { db, userId, tx, save, paths, check } = await setup(t);
  let condition = "";
  const engine = new SyncEngine({db,transport:{...tx,async pushMovementAndPull(...args) {
    const reply = await tx.pushMovementAndPull(...args);
    if (condition === "missing") return {results:reply.results};
    if (condition === "foreign") reply.changes.tables.accounts.rows.push({ id:501,workspace_id:2 });
    if (condition === "cursor") await db.run("DELETE FROM sync_cursors WHERE table_name='accounts'");
    if (condition === "edit") {
      await updateMovementLocal(db,{workspaceId:1,userId,id:args[0].row_id,fields:{source_amount:1.30}});
    }
    return reply;
  }}});
  assert.equal((await engine.syncNow(1)).error,null);
  paths();
  for (condition of ["missing","cursor","foreign","edit","forced"]) {
    await save(condition);
    const report = await engine.syncNow(1,{forceReconcile:condition === "forced"});
    assert.equal(report.error,null);
    assert.equal(report.applied,condition === "edit" ? 2 : 1);
    const calls = paths();
    assert.equal(calls[0],condition === "forced" ? "push_batch" : "push_and_pull");
    assert.ok(calls.includes("pull_changes"));
    if (condition === "edit") assert.ok(calls.includes("push_batch"));
  }
  assert.equal(await db.get("select id from accounts where workspace_id=2"),null);
  await check(5,-6.22);
});

test("the combined endpoint rejects invalid cursors, non-inserts, foreign scopes and revoked users without writing", async t => {
  const { d, tx, userId } = await setup(t);
  const op = { workspace_id:1, op_id:randomUUID(), kind:"insert", row_id:11, table:"movements", fields };
  const send = (input,cursors={}) => tx.pushMovementAndPull(input,cursors,["movements"],10);
  await assert.rejects(send(op,{movements:{since:"invalid"}}),/400/);
  await assert.rejects(send({...op,kind:"delete"}),/400/);
  await assert.rejects(send({...op,workspace_id:2}),/403/);
  await d.db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(userId).run();
  await assert.rejects(send(op),/403/);
  for (const table of ["movements","revisions","sync_applied_ops"]) {
    assert.equal((await d.db.prepare("SELECT count(*) n FROM " + table).first()).n,0);
  }
});

test("a mismatched receipt leaves the local movement pending until a verified replay", async t => {
  const { db, tx, save, check } = await setup(t);
  let now = Date.now(), corrupt;
  const engine = new SyncEngine({db,now:()=>now,transport:{...tx,async pushMovementAndPull(...args) {
    const reply = await tx.pushMovementAndPull(...args);
    if (corrupt) corrupt(reply.results[0]);
    return reply;
  }}});
  assert.equal((await engine.syncNow(1)).error,null);
  await save("replay");
  for (corrupt of [
    receipt => { receipt.row.workspace_id = 2; },
    receipt => { receipt.status = "unknown"; },
    receipt => { receipt.status = "noop"; delete receipt.row; },
    receipt => { receipt.table = "accounts"; },
    receipt => { receipt.row_id += 1; },
    receipt => { receipt.row.source_amount = "1.24"; },
    receipt => { receipt.row.source_account_id = 2; },
    receipt => { receipt.status = "noop"; receipt.row.client_dedupe_key = "other"; },
  ]) {
    const report = await engine.syncNow(1);
    assert.equal(report.retried,1);
    assert.equal(report.applied,0);
    assert.equal(await countOutbox(db),1);
    assert.equal(await db.get("select id from movements where workspace_id=2"),null);
    now += 301000;
  }
  corrupt = null;
  assert.equal((await engine.syncNow(1)).applied,1);
  await check(1,-1.23);
});

test("a verified duplicate adopts the existing ID and a conflicting amount is rejected", async t => {
  const { db, tx, save, check } = await setup(t);
  const engine = new SyncEngine({db,transport:tx});
  assert.equal((await engine.syncNow(1)).error,null);
  for (const [i,key] of ["same","conflict"].entries()) {
    const pending = await save(key);
    const id = 1001+i;
    assert.notEqual(pending.id,id);
    const [saved] = await tx.pushBatch([{ workspace_id:1, op_id:randomUUID(), kind:"insert", row_id:id,
      table:"movements", fields:{...fields,client_dedupe_key:key,source_amount:i ? 1.24 : 1.23} }]);
    assert.equal(saved.status,"applied");
    const report = await engine.syncNow(1);
    assert.equal(report.error,null);
    assert.equal(report.applied,1-i);
    assert.equal(report.rejected,i);
    assert.equal(await db.get("SELECT id FROM movements WHERE id=?",[pending.id]),null);
    await check(1+i,i ? -2.47 : -1.23);
  }
});

test("attached proof expires without sliding, rechecks in-flight changes and replays safely", async t => {
  const { d, db, tx, save, paths, check } = await setup(t,true);
  await d.db.prepare(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'fixture','1.98','monthly','2026-01-01')`).run();
  await d.db.prepare(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    VALUES(1,'2026-01-01','1.98')`).run();
  let now = Date.now(), action, sent, unchanged;
  const engine = new SyncEngine({db,now:()=>now,transport:{...tx,async pushMovementAndPull(...args) {
    sent = args[4];
    const reply = await tx.pushMovementAndPull(...args);
    unchanged = reply.changes.history_unchanged;
    assert.equal(d.metrics.at(-1).dbCalls,1);
    if (action==="wrong") reply.changes.history_token = "a".repeat(64);
    if (action==="expired") now+=300000;
    if (action==="deleted") await db.run("DELETE FROM subscription_occurrences WHERE id=1");
    if (action==="lost") throw Error("Network request failed");
    if (action==="retry") assert.equal(reply.results[0].replayed,true);
    return reply;
  }}});
  assert.equal((await engine.syncNow(1)).error,null);
  let n=0;
  async function confirm(step,hit,reload=false) {
    action=step;
    if (step!=="retry") await save("key-"+n);
    paths();
    const report = await engine.syncNow(1);
    assert.equal(report.error,null);
    assert.equal(report.applied,1);
    assert.equal(unchanged,hit);
    assert.equal(!!sent,hit);
    const calls = paths();
    assert.equal(calls[0],"push_and_pull");
    assert.equal(calls.includes("pull_changes"),reload);
    assert.equal((await db.get("SELECT money_cents FROM subscription_occurrences WHERE id=1")).money_cents,198);
    n++;
  }
  now+=299999;
  await confirm("stable",true);
  now+=1;
  await confirm("ttl",false);
  await confirm("expired",true,true);
  await confirm("wrong",true,true);
  await confirm("deleted",true,true);
  await engine.syncNow(1);
  now-=1000;
  await confirm("clock",false);
  action="lost";
  await save("key-"+n);
  assert.equal((await engine.syncNow(1)).retried,1);
  assert.equal(await countOutbox(db),1);
  now+=60000;
  await confirm("retry",false);
  await check(n,-8.61);
});

test("partial payment edits and removals roll back together, reapply once and never renew the TTL", async t=>{
  const { d, db, tx, save, paths, check } = await setup(t,true,true);
  const run = sql=>d.db.prepare(sql).run();
  await run(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'fixture','1.98','monthly','2026-01-01'),(2,'other','2.33','monthly','2026-01-01')`);
  await run(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    VALUES(1,'2026-01-01','1.98'),(1,'2026-02-01','2.03'),(2,'2026-01-01','2.33')`);
  const values = async ()=>(await db.all("SELECT money_cents FROM subscription_occurrences ORDER BY id")).map(r=>r.money_cents);
  const proof = async ()=>JSON.parse((await db.get("SELECT value FROM meta WHERE key='subscription_history_proof'")).value);
  let now=Date.now(), corrupt, invalidate=false;
  const engine = new SyncEngine({db,now:()=>now,transport:{...tx,async pullChanges(...args) {
    const response = await tx.pullChanges(...args);
    if (corrupt) corrupt(response.history_delta);
    if (invalidate) await db.run("DELETE FROM subscription_occurrences WHERE id=1");
    return response;
  }}});
  assert.equal((await engine.syncNow(1)).error,null);
  const initial = await proof();
  await run("UPDATE subscription_occurrences SET expected_amount='2.05' WHERE id=1");
  await run("DELETE FROM subscription_occurrences WHERE id=2");
  for (corrupt of [
    delta=>{delta.base="b".repeat(64);},
    delta=>{delta.workspace_id=2;},
    delta=>{delta.rows[0].workspace_id=2;},
    delta=>{delta.rows[0].subscription_id=2;},
    delta=>{delta.rows[0].expected_amount="1.001";},
    delta=>{delta.deleted=[];},
    delta=>{delta.ids=[1,1];},
    delta=>{delta.deleted=[1];},
  ]) {
    assert.ok((await engine.syncNow(1)).error);
    assert.deepEqual(await values(),[198,203]);
    assert.deepEqual(await proof(),initial);
  }
  corrupt=null;
  await db.exec(`CREATE TRIGGER fail_payment_delete BEFORE DELETE ON subscription_occurrences
    WHEN OLD.id=2 BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;`);
  assert.match((await engine.syncNow(1)).error,/synthetic rollback/);
  assert.deepEqual(await values(),[198,203]);
  assert.deepEqual(await proof(),initial);
  await db.exec("DROP TRIGGER fail_payment_delete");
  now+=299999;
  await save("patch");
  paths();
  const report=await engine.syncNow(1);
  assert.equal(report.error,null);
  assert.equal(report.applied,1);
  assert.equal(d.metrics[0].historyChanged,1);
  assert.equal(d.metrics[0].historyDeleted,1);
  assert.deepEqual(paths(),["push_and_pull"]);
  assert.deepEqual(await values(),[205]);
  assert.notEqual((await proof()).token,initial.token);
  assert.equal((await proof()).checkedAt,initial.checkedAt);
  await check(1,-1.23);
  now++;
  assert.equal((await engine.syncNow(1)).error,null);
  assert.equal(d.metrics[0].historyIds,1);
  assert.deepEqual(paths(),["pull_changes","sync_live_ids"]);
  await run("UPDATE subscription_occurrences SET expected_amount='2.12' WHERE id=1");
  invalidate=true;
  assert.equal((await engine.syncNow(1)).error,null);
  assert.deepEqual(paths(),["pull_changes","pull_subscription_occurrences"]);
  assert.deepEqual(await values(),[212]);
});

test("a WAL mirror reopened offline catches up through 16 changes and reconciles a longer gap", async t=>{
  const d=await server({historyDeltas:true});
  t.after(d.close);
  const uid=randomUUID();
  await d.addMember(1,uid);
  const run = q=>d.db.prepare(q).run();
  await run(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'fixture','1.98','monthly','2026-01-01')`);
  await run(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    VALUES(1,'2026-01-01','1.98'),(1,'2026-02-01','2.03')`);
  const dir=await mkdtemp(join(tmpdir(),"dm-payments-"));
  const file=join(dir,"mirror.db");
  let db;
  t.after(async ()=>{
    if (db) await db.close();
    await rm(dir,{recursive:true});
  });
  let offline=false, reply;
  const tx=d.transportFor(uid,{historyVersions:true,historyDeltas:true,failAll:()=>offline});
  const sync=()=>new SyncEngine({db,transport:{...tx,async pullChanges(...args) {
    reply=await tx.pullChanges(...args);
    return reply;
  }}}).syncNow(1);
  const open=async ()=>{
    db=createTestDriver(file);
    await db.exec("pragma journal_mode=wal; pragma synchronous=normal;");
  };
  const close=async ()=>{ await db.close(); db=null; };
  const amounts=async ()=>(await db.all("SELECT money_cents FROM subscription_occurrences ORDER BY id")).map(r=>r.money_cents);
  await open();
  assert.equal((await sync()).error,null);
  assert.deepEqual(await amounts(),[198,203]);
  await close();
  for(let i=0;i<15;i++) await run(`UPDATE subscription_occurrences SET expected_amount='3.${10+i}' WHERE id=1`);
  await run("DELETE FROM subscription_occurrences WHERE id=2");
  await open();
  offline=true;
  assert.match((await sync()).error,/Network request failed/);
  assert.deepEqual(await amounts(),[198,203]);
  offline=false;
  assert.equal((await sync()).error,null);
  assert.deepEqual(reply.history_delta.ids,[1,2]);
  assert.deepEqual(await amounts(),[324]);
  await close();
  await open();
  assert.deepEqual(await amounts(),[324]);
  assert.equal((await sync()).error,null);
  assert.equal(reply.history_unchanged,true);
  await close();
  for(let i=0;i<17;i++) await run(`UPDATE subscription_occurrences SET expected_amount='4.${10+i}' WHERE id=1`);
  await open();
  assert.equal((await sync()).error,null);
  assert.deepEqual(reply.subscription_history.live_ids,[1]);
  assert.deepEqual(await amounts(),[426]);
  assert.equal(await countOutbox(db),0);
});

test("a concurrent offline insert survives compact reconciliation and is confirmed once",async t=>{
  const {d,tx,db,save,check}=await setup(t,true,true,true);
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<100)
    INSERT INTO movements(workspace_id,movement_type,status,occurred_at,source_account_id,source_amount)
      SELECT 1,'expense','posted','2026-01-01T00:00:00Z',1,'1.23' FROM seq`).run();
  let concurrent=false,saved;
  const engine=new SyncEngine({db,transport:{...tx,async liveIds(...args) {
    const live=await tx.liveIds(...args);
    if(concurrent) {
      assert.equal(d.metrics.at(-1).ranges,2);
      saved=await save("pending-while-reading");
      assert.ok(saved && !live.movements.includes(saved.id));
      concurrent=false;
    }
    return live;
  }}});
  assert.equal((await engine.syncNow(1)).error,null);
  await check(100,-123);
  await d.db.prepare("DELETE FROM movements WHERE id=7").run();
  concurrent=true;
  assert.equal((await engine.syncNow(1,{forceReconcile:true})).error,null);
  assert.equal(await countOutbox(db),1);
  assert.equal(await db.get("SELECT id FROM movements WHERE id=7"),null);
  assert.equal((await db.get("SELECT source_cents FROM movements WHERE id=?",[saved.id])).source_cents,123);
  assert.equal((await save("pending-while-reading")).id,saved.id);
  const report=await engine.syncNow(1);
  assert.equal(report.error,null);
  assert.equal(report.applied,1);
  await check(100,-123);
});

for(const singleRead of [false,true]) {
  const strategy=singleRead?"single read":"combined";
  test(strategy+" pages match the normal read, including personal goals and receipt replay",async t=>{
    const {d,tx,userId}=await setup(t,true,true,true,true,singleRead);
    const op={workspace_id:1,op_id:randomUUID(),kind:"insert",row_id:71,table:"movements",
      fields:{...fields,metadata:{labels:["one","two"]},client_dedupe_key:"probe"}};
    const run=(query,...args)=>d.db.prepare(query).bind(...args).run();
    await run("insert into workspace_financial_goals(workspace_id,user_id,monthly_savings_target) values(1,?,'31.41')",randomUUID());
    await run("insert into movements(workspace_id,source_account_id,movement_type,occurred_at) values(2,2,'expense','2025-01-01T00:00:00Z')");
    const initial=await tx.pullChanges(1,{},direct,100);
    const cursors=Object.fromEntries(direct.map(name=>[name,initial.tables[name].next]));
    cursors.subscription_occurrences=initial.subscription_history.next;
    const token=initial.history_token;
    const confirm=(input=op,base=cursors,proof=token)=>tx.pushMovementAndPull(input,base,direct,100,proof);
    await assert.rejects(confirm(op,{...cursors,accounts:{since:"bad"}}),/400/);
    const reply=await confirm();
    assert.equal(d.metrics.at(-1).queries,singleRead?5:11);
    assert.equal(d.metrics.at(-1).echo,true);
    assert.equal(d.metrics.at(-1).dbCalls,1);
    assert.equal(reply.changes.history_unchanged,true);
    assert.deepEqual(reply.changes.tables.movements.rows,[reply.results[0].row]);
    assert.deepEqual(reply.results[0].row.metadata,op.fields.metadata);
    const control=await tx.pullChanges(1,cursors,direct,100,token);
    for(const name of direct) {
      const page=reply.changes.tables[name];
      assert.deepEqual(page.rows,control.tables[name].rows);
      assert.equal(page.has_more,control.tables[name].has_more);
      if(page.rows.length) assert.deepEqual(page.next,control.tables[name].next);
      else assert.ok(page.next.since<=control.tables[name].next.since);
    }
    const replay=await confirm();
    assert.equal(replay.results[0].replayed,true);
    assert.deepEqual(replay.changes.tables.movements.rows,control.tables.movements.rows);
    const mismatch=await confirm({...op,fields:{...fields,source_amount:"3.99"}});
    assert.equal(mismatch.results[0].code,"invalid_op");
    assert.equal(mismatch.changes,undefined);
    const current={...cursors,movements:control.tables.movements.next};
    await run("insert into workspace_financial_goals(workspace_id,user_id,monthly_savings_target) values(1,?,'22.01')",userId);
    const changed=await confirm({...op,op_id:randomUUID(),row_id:72,fields},current);
    assert.equal(changed.results[0].status,"applied");
    assert.deepEqual(changed.changes.tables.workspace_financial_goals.rows.map(r=>r.user_id),[userId]);
    const goals=(await tx.pullChanges(1,current,direct,100,token)).tables.workspace_financial_goals.rows;
    assert.deepEqual(goals.map(r=>r.user_id),[userId]);
    await run("delete from workspace_members where user_id=?",userId);
    await assert.rejects(confirm(),/403/);
    await assert.rejects(confirm({...op,row_id:73,op_id:randomUUID(),fields}),/403/);
    assert.equal((await d.db.prepare("select count(*) n from movements where workspace_id=1").first()).n,2);
  });

  test(strategy+" confirmation includes account edits, changed payments and concurrent movements",async t=>{
    const {d,db,tx,save,check,paths}=await setup(t,true,true,true,true,singleRead);
    const run=query=>d.db.prepare(query).run();
    await run("insert into subscriptions(workspace_id,name,amount,frequency,next_due_date) values(1,'one','1.98','monthly','2026-01-01')");
    await run("insert into subscription_occurrences(subscription_id,due_date,expected_amount) values(1,'2026-01-01','1.98')");
    let lose=false,now=Date.now();
    const engine=new SyncEngine({db,now:()=>now,transport:{...tx,async pushMovementAndPull(...args){
      const reply=await tx.pushMovementAndPull(...args);
      if(lose) { lose=false; throw Error("Network request failed"); }
      return reply;
    }}});
    assert.equal((await engine.syncNow(1)).error,null);
    paths();
    for(const [i,sql] of [
      null,
      "update accounts set name='updated' where id=1",
      "update subscription_occurrences set expected_amount='2.03' where id=1",
      "insert into movements(id,workspace_id,source_account_id,source_amount,status,movement_type,occurred_at) values(1001,1,1,'2.00','posted','expense','2026-01-01T00:00:00Z')",
    ].entries()) {
      if(sql) await run(sql);
      await save("probe-"+i);
      const report=await engine.syncNow(1);
      assert.equal(report.error,null);
      assert.equal(report.applied,1);
      assert.equal(d.metrics[0].queries,singleRead?5:11);
      assert.deepEqual(paths(),["push_and_pull"]);
      if(i===1) assert.equal(JSON.parse((await db.get("select data from accounts where id=1")).data).name,"updated");
      if(i===2) assert.equal((await db.get("select money_cents from subscription_occurrences")).money_cents,203);
    }
    await check(5,-6.92);
    await save("lost-probe");
    lose=true;
    assert.equal((await engine.syncNow(1)).retried,1);
    assert.equal(await countOutbox(db),1);
    now+=60000;
    assert.equal((await engine.syncNow(1)).applied,1);
    await check(6,-8.15);
  });
}

test("combined confirmation seeks past 10000 tied timestamps and keeps the next page",async t=>{
  const {d,tx}=await setup(t,true,true,true,true);
  const tied="2040-01-01T00:00:00.000001Z";
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<10000)
    INSERT INTO movements(workspace_id,movement_type,occurred_at,updated_at)
      SELECT 1,'expense',?,? FROM seq`).bind(tied,tied).run();
  await d.db.prepare(`insert into movements(workspace_id,movement_type,occurred_at,updated_at)
    values(2,'expense',?,?),(1,'expense',?,'2040-01-01T00:00:00.000002Z')`).bind(tied,tied,tied).run();
  const op={workspace_id:1,op_id:randomUUID(),kind:"insert",row_id:11000,table:"movements",fields};
  async function page(cursor) {
    const reply=await tx.pushMovementAndPull(op,{movements:cursor},["movements"],2,null);
    assert.ok(d.metrics.at(-1).read<100,String(d.metrics.at(-1).read));
    assert.equal(reply.results[0].status,"applied");
    return reply.changes.tables.movements;
  }
  const first=await page({since:tied,after_id:9998});
  assert.deepEqual(first.rows.map(r=>r.id),[9999,10000]);
  assert.equal(first.has_more,true);
  assert.deepEqual(first.next,{since:tied,after_id:10000});
  const last=await page(first.next);
  assert.deepEqual(last.rows.map(r=>r.id),[10002]);
  assert.equal(last.has_more,false);
  assert.deepEqual((await page(last.next)).rows,[]);
});
test("single read repairs expired proofs with exact payment pages, without exposing other workspaces",async t=>{
  const {d,tx,userId}=await setup(t,true,true,true,true,true);
  const run=(sql,...values)=>d.db.prepare(sql).bind(...values).run();
  await run(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'first','3.21','monthly','2026-01-01'),(2,'private','7.89','monthly','2026-01-01')`);
  const initial=await tx.pullChanges(1,{},direct,100);
  const base=Object.fromEntries(direct.map(name=>[name,initial.tables[name].next]));
  base.subscription_occurrences=initial.subscription_history.next;
  const tied="2040-01-01T00:00:00.000001Z";
  await run(`WITH RECURSIVE days(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM days WHERE i<20)
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount,updated_at)
      SELECT 1,date('2026-01-01','+'||i||' days'),'3.21',? FROM days`,tied);
  await run(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount,updated_at)
    VALUES(2,'2026-01-01','7.89',?)`,tied);
  const op={workspace_id:1,op_id:randomUUID(),kind:"insert",row_id:1,table:"movements",fields};
  async function compare(cursors,proof) {
    const reply=await tx.pushMovementAndPull(op,cursors,direct,16,proof);
    assert.equal(d.metrics.at(-1).queries,5);
    const ordinary=await tx.pullChanges(1,cursors,direct,16,proof);
    const history=reply.changes.subscription_history;
    assert.deepEqual({...history,server_time:null},{...ordinary.subscription_history,server_time:null});
    assert.deepEqual(history.live_ids,Array.from({length:20},(_,i)=>i+1));
    assert.equal(reply.changes.history_token,ordinary.history_token);
    return reply.changes;
  }
  const first=await compare(base,initial.history_token);
  assert.equal(first.history_token,null);
  assert.equal(first.subscription_history.has_more,true);
  assert.equal(first.subscription_history.rows.length,16);
  const next={...base,subscription_occurrences:first.subscription_history.next};
  const last=await compare(next,initial.history_token);
  assert.deepEqual(last.subscription_history.rows.map(r=>r.id),[17,18,19,20]);
  assert.equal(last.subscription_history.has_more,false);
  await run("UPDATE subscription_occurrences SET expected_amount='6.54' WHERE id=4");
  await run("UPDATE subscription_occurrences SET expected_amount='6.55' WHERE id=4");
  await run("DELETE FROM subscription_occurrences WHERE id=3");
  const delta=await tx.pushMovementAndPull(op,next,direct,16,last.history_token);
  const ordinary=await tx.pullChanges(1,next,direct,16,last.history_token);
  assert.deepEqual(delta.changes.history_delta,ordinary.history_delta);
  assert.deepEqual(delta.changes.history_delta.ids,[3,4]);
  assert.deepEqual(delta.changes.history_delta.deleted,[3]);
  assert.equal(delta.changes.history_delta.rows[0].expected_amount,"6.55");
  assert.equal(delta.results[0].replayed,true);
  await run("update workspace_members set role='viewer' where user_id=?",userId);
  await assert.rejects(tx.pushMovementAndPull(op,next,direct,16,last.history_token),/403/);
});

test("single read binds every nonzero cursor, seeks past 10000 ties and preserves page boundaries",async t=>{
  const {d,tx}=await setup(t,true,true,true,true,true);
  const tied="2040-01-01T00:00:00.000001Z";
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<10018)
    INSERT INTO movements(workspace_id,movement_type,occurred_at,updated_at)
      SELECT 1,'expense',?,? FROM seq`).bind(tied,tied).run();
  const token=(await tx.pullChanges(1,{},["accounts"],16)).history_token;
  const op={workspace_id:1,op_id:randomUUID(),kind:"insert",row_id:11000,table:"movements",fields};
  const cursors=Object.fromEntries([...direct,"subscription_occurrences"].map(t=>[t,{since:tied,after_id:10000}]));
  async function pull() {
    const result=await tx.pushMovementAndPull(op,cursors,direct,16,token);
    const cost=d.metrics.at(-1);
    assert.equal(cost.queries,5);
    assert.equal(cost.dbCalls,1);
    assert.ok(cost.read<500,String(cost.read));
    return result.changes;
  }
  const first=await pull();
  assert.equal(first.history_unchanged,undefined);
  assert.equal(first.tables.movements.has_more,true);
  assert.deepEqual(first.tables.movements.rows.map(r=>r.id),Array.from({length:16},(_,i)=>10001+i));
  cursors.movements=first.tables.movements.next;
  const last=await pull();
  assert.deepEqual(last.tables.movements.rows.map(r=>r.id),[10017,10018]);
  assert.equal(last.history_unchanged,true);
  assert.equal(last.tables.movements.has_more,false);
});

test("single read rechecks membership at execution, even if prepared while authorized",async t=>{
  const {d,tx,userId}=await setup(t,true,true,true,true,true);
  const initial=await tx.pullChanges(1,{},direct,100);
  const ctx={ws:1,uid:userId,historyVersions:true,historyDeltas:true,combinedPages:true,singleRead:true,
    sql:(statement,...args)=>d.db.prepare(statement).bind(...args)};
  const body={tables:direct,cursors:{subscription_occurrences:initial.subscription_history.next},
    limit:100,include_history:true,history_token:initial.history_token,history_deltas:true};
  const plan=planChanges(ctx,body);
  assert.equal(plan.statements.length,1);
  const before=await d.db.batch(plan.statements);
  assert.equal(plan.finish(before).tables.accounts.rows[0].name,"fixture");
  await d.db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(userId).run();
  const after=await d.db.batch(plan.statements);
  assert.deepEqual(after[0].results,[]);
  assert.throws(()=>plan.finish(after),e=>e.status===403);
});
