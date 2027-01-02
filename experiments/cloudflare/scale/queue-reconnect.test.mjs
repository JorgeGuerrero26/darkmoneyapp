import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { stamp, verify } from "./movement-fixtures.mjs";
import { server } from "../server.mjs";
import { configureHistory, configureReconciliation, httpTransport, pgListener } from "../phase-b/http-control.mjs";
import { seedBoth, seedWorker, compareLedgers } from "./ledger-fixtures.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { createMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
const { addPoolIds } = require("../../../lib/offline/id-pool.ts");
const { computeAccountBalances } = require("../../../lib/offline/movement-store.ts");
const size=100000, history=10000, count=100;

function stats(values) {
  assert.equal(values.length,count);
  assert.ok(values.every(Number.isFinite));
  const sorted=[...values].sort((a,b)=>a-b);
  return [(sorted[49]+sorted[50])/2,sorted[94]].map(n=>+n.toFixed(3));
}

async function client(t,backend,origin,auth) {
  const metrics=[],db=createTestDriver();
  t.after(()=>db.close());
  const transport=httpTransport(origin,auth,metrics,{historyDeltas:true,idRanges:true,attached:true,compactConfirm:true});
  delete transport.reserveIdBlocks;
  const engine=new SyncEngine({db,transport});
  for(let n=0;n<2;n++) assert.equal((await engine.syncNow(1)).error,null);
  assert.equal(metrics.at(-1).historyIds,history);
  // Keep ID replenishment outside all timed runs, using the actual reservation RPC.
  for(let i=0;i<5;i++) await addPoolIds(db,1,"movements",await transport.reserveIds(1,"movements",200));
  metrics.length=0;
  return {backend,db,metrics,engine,save:[],confirm:[],push:[],pull:[],ids:[]};
}

async function sample(c,inputs) {
  const {db,engine,metrics,save,confirm,push,pull,ids}=c;
  metrics.length=0;
  const from=performance.now();
  const saved=[];
  for(const input of inputs) saved.push(await createMovementLocal(db,input));
  save.push(performance.now()-from);
  assert.equal(new Set(saved.map(r=>r.id)).size,inputs.length);
  assert.equal((await createMovementLocal(db,inputs[0])).id,saved[0].id);
  assert.equal(await countOutbox(db),inputs.length);
  assert.equal(metrics.length,0);
  const start=performance.now();
  const report=await engine.syncNow(1,{forceReconcile:true});
  confirm.push(performance.now()-start);
  assert.equal(report.error,null);
  assert.equal(report.applied,inputs.length);
  assert.equal(report.retried+report.review+report.rejected,0);
  assert.equal(await countOutbox(db),0);
  assert.deepEqual(metrics.map(m=>m.path),["push_batch","pull_changes","sync_live_ids"]);
  assert.equal(metrics[1].historyIds,history);
  push.push(metrics[0]);
  pull.push(metrics[1].elapsedMs);
  ids.push(metrics[2].elapsedMs);
}

test("recover ten offline movements 100 times with full reconciliation on PostgreSQL and two D1 paths",async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const userId=randomUUID(),auth="Bearer "+randomUUID();
  const workers=[];
  for(const batchMovements of [false,true]) {
    const d=await server({historyDeltas:true,combinedPages:true,batchMovements,verify:h=>h===auth?userId:null});
    t.after(d.close);
    workers.push(d);
  }
  for(const lab of [pg,...workers]) await lab.addMember(1,userId);
  await seedBoth(pg,workers[0],size,history);
  await seedWorker(workers[1],size,history);
  const tx=pg.transportFor(userId);
  await configureHistory(pg,userId,tx,true,true);
  await configureReconciliation(pg);
  const pgOrigin=await pgListener(t,tx,auth);
  const clients=[];
  for(const [backend,origin] of [["PG",pgOrigin],["D1",workers[0].origin],["batch",workers[1].origin]])
    clients.push(await client(t,backend,origin,auth));
  const opening=await verify(pg,clients[0].db,size);
  for(let i=0;i<count;i++) {
    const inputs=Array.from({length:10},(_,j)=>{
      const key="offline-"+i+"-"+j;
      const entry=j<7 || j===9 ? {movement_type:"expense",source_account_id:1,source_amount:1.23}
        : {movement_type:"income",destination_account_id:1,destination_amount:2.01};
      return {workspaceId:1,userId,fields:{...entry,status:j===9?"pending":"posted",
        occurred_at:stamp,description:key,client_dedupe_key:key}};
    });
    for(let j=0;j<clients.length;j++) await sample(clients[(i+j)%clients.length],inputs);
  }
  const costs={};
  for(const {backend,db,save,confirm,push,pull,ids} of clients) {
    const [account]=await computeAccountBalances(db,1);
    assert.equal(account.currentBalance,(opening-count*(7*123-2*201))/100);
    const totals={};
    for(const key of ["sent","received",...(backend==="PG"?[]:["queries","read","written","dbCalls"])])
      totals[key]=push.reduce((sum,row)=>sum+row[key],0);
    costs[backend]=totals;
    t.diagnostic(JSON.stringify({backend,count,save10:stats(save),confirm:stats(confirm),push:stats(push.map(r=>r.elapsedMs)),
      pull:stats(pull),ids:stats(ids),pushTotals:totals}));
  }
  assert.equal(costs.batch.dbCalls,count);
  assert.ok(costs.batch.dbCalls<costs.D1.dbCalls);
  assert.equal(costs.batch.queries,costs.D1.queries);
  assert.equal(costs.batch.written,costs.D1.written);
  for(const d of workers) {
    const receipts=await d.db.prepare("SELECT count(*) n FROM sync_applied_ops WHERE workspace_id=1 AND user_id=?").bind(userId).first();
    assert.equal(receipts.n,10*count);
  }
  await compareLedgers(pg,workers[0],clients,size+10*count,history);
  await compareLedgers(pg,workers[1],[],size+10*count,history);
});
