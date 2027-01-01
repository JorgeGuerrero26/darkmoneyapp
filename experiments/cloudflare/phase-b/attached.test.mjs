import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "tsx/cjs";
import { server } from "../server.mjs";
import { httpTransport } from "./http-control.mjs";

const require = createRequire(import.meta.url);
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal, updateMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { computeAccountBalances } = require("../../../lib/offline/movement-store.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");

const fields = { source_account_id:1, source_amount:1.23, movement_type:"expense",
  status:"posted", occurred_at:"2026-01-01T00:00:00Z" };

async function setup(t,historyVersions=false,historyDeltas=false,idRanges=false) {
  const userId = randomUUID(), auth = "Bearer " + randomUUID();
  const d = await server({historyVersions,historyDeltas,verify: h => h === auth ? userId : null});
  t.after(d.close);
  await d.addMember(1,userId);
  await d.db.prepare("INSERT INTO accounts(workspace_id,name) VALUES(1,'fixture'),(2,'private')").run();
  const tx = httpTransport(d.origin,auth,d.metrics,{includeHistory:true,attached:true,historyVersions,historyDeltas,idRanges});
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
