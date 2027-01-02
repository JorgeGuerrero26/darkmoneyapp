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
  const sorted=[...values].sort((a,b)=>a-b);
  return [(sorted[49]+sorted[50])/2,sorted[94]].map(n=>+n.toFixed(3));
}

async function client(t,backend,origin,auth) {
  const metrics=[],db=createTestDriver();
  t.after(()=>db.close());
  const transport=httpTransport(origin,auth,metrics,{historyDeltas:true,idRanges:true,attached:true,compactConfirm:backend!=="D1"});
  delete transport.reserveIdBlocks;
  const engine=new SyncEngine({db,transport});
  for(let n=0;n<2;n++) assert.equal((await engine.syncNow(1)).error,null);
  assert.equal(metrics.at(-1).historyIds,history);
  // Keep ID replenishment outside all timed runs, using the actual reservation RPC.
  await addPoolIds(db,1,"movements",await transport.reserveIds(1,"movements",200));
  metrics.length=0;
  return {backend,db,metrics,engine};
}

async function sample(c,input,scenario,i) {
  const {db,engine,metrics,save,confirm,http,backend}=c;
  const offset=metrics.length;
  const from=performance.now();
  const saved=await createMovementLocal(db,input);
  save.push(performance.now()-from);
  assert.ok(saved);
  assert.equal((await createMovementLocal(db,input)).id,saved.id);
  const start=performance.now();
  const report=await engine.syncNow(1);
  confirm.push(performance.now()-start);
  assert.equal(report.error,null);
  assert.equal(report.applied,1);
  assert.equal(report.retried+report.review+report.rejected,0);
  assert.equal(await countOutbox(db),0);
  const cycle=metrics.slice(offset);
  http.push(cycle.reduce((n,r)=>n+r.elapsedMs,0));
  const changed=scenario!=="mixed" || i===50;
  assert.deepEqual(cycle.map(m=>m.path),["push_and_pull"]);
  assert.equal(!!cycle[0].compact,backend!=="D1");
  assert.equal(!!cycle[0].echo,backend!=="D1");
  if(backend!=="PG") {
    assert.equal(cycle[0].queries,{D1:21,combined:11,single:5}[backend]);
    assert.ok(cycle.every(m=>m.dbCalls===1 && m.read<1000));
  }
  if(changed && scenario!=="account") {
    assert.equal(cycle.at(-1).historyChanged,1);
    assert.equal((await db.get("select money_cents from subscription_occurrences where id=1")).money_cents,scenario==="mixed"?1936:2000+i);
    assert.equal(await db.get("select id from subscription_occurrences where id=2"),null);
  } else assert.equal(cycle.at(-1).historyUnchanged,true);
  if(scenario==="account") assert.equal(JSON.parse((await db.get("select data from accounts where id=1")).data).name,"revision-"+i);
}

for(const [baseline,candidate] of [["D1","combined"],["combined","single"]])
test(candidate+" vs "+baseline+": compare 100 confirmations per flow with two independent D1 ledgers and PostgreSQL", async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const userId=randomUUID(),auth="Bearer "+randomUUID();
  const workers=[];
  for(const backend of [baseline,candidate]) {
    const d=await server({historyDeltas:true,combinedPages:backend!=="D1",singleRead:backend==="single",verify:h=>h===auth?userId:null});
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
  for(const [backend,origin] of [["PG",pgOrigin],[baseline,workers[0].origin],[candidate,workers[1].origin]])
    clients.push(await client(t,backend,origin,auth));
  let balance=await verify(pg,clients[0].db,size);
  const change=async sql=>{
    await pg.admin.exec(sql);
    for(const d of workers) await d.db.prepare(sql).run();
  };
  for(const scenario of ["mixed","account","payment"]) {
    for(const c of clients) Object.assign(c,{save:[],confirm:[],http:[]});
    for(let i=0;i<count;i++) {
      if(scenario==="mixed" && i===50) {
        await change("update subscription_occurrences set expected_amount='19.36' where id=1");
        await change("delete from subscription_occurrences where id=2");
      }
      if(scenario==="account") await change(`update accounts set name='revision-${i}' where id=1`);
      if(scenario==="payment") await change(`update subscription_occurrences set expected_amount='${((2000+i)/100).toFixed(2)}' where id=1`);
      const key="confirmation-"+scenario+"-"+i;
      const input={workspaceId:1,userId,fields:{movement_type:"expense",status:"posted",
        source_account_id:1,source_amount:1.23,occurred_at:stamp,description:key,client_dedupe_key:key}};
      for(let j=0;j<clients.length;j++) await sample(clients[(i+j)%clients.length],input,scenario,i);
    }
    balance-=count*123;
    const costs={};
    for(const {backend,db,metrics,save,confirm,http} of clients) {
      const [account]=await computeAccountBalances(db,1);
      assert.equal(account.currentBalance,balance/100);
      const totals={};
      for(const key of ["sent","received",...(backend==="PG"?[]:["queries","read","written","dbCalls"])])
        totals[key]=metrics.reduce((sum,row)=>sum+row[key],0);
      costs[backend]=totals;
      t.diagnostic(JSON.stringify({scenario,backend,count,save:stats(save),confirm:stats(confirm),http:stats(http),requests:metrics.length,echo:metrics.filter(m=>m.echo).length,...totals}));
      metrics.length=0;
    }
    assert.equal(costs[candidate].written,costs[baseline].written);
    if(candidate==="single") {
      assert.ok(costs.single.read<costs.combined.read);
      assert.equal(costs.single.dbCalls,costs.combined.dbCalls);
      assert.equal(costs.single.sent,costs.combined.sent);
      assert.equal(costs.single.received,costs.combined.received);
    } else {
      assert.ok(costs.combined.read<costs.D1.read);
      assert.ok(costs.combined.received<0.65*costs.D1.received);
    }
  }
  await compareLedgers(pg,workers[0],clients,size+3*count,history-1);
  await compareLedgers(pg,workers[1],[],size+3*count,history-1);
});
