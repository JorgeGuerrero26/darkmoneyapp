import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { seedBoth, compareLedgers } from "./ledger-fixtures.mjs";
import { verify } from "./movement-fixtures.mjs";
import { server } from "../server.mjs";
import { configureHistory, configureReconciliation, httpTransport, pgListener } from "../phase-b/http-control.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
const { computeAccountBalances } = require("../../../lib/offline/movement-store.ts");
const size = 100000, history = 10000, count = 100;
const period = 300000;

function stats(series) {
  assert.equal(series.length,count);
  const sorted = [...series].sort((a,b)=>a-b);
  return [(sorted[49]+sorted[50])/2,sorted[94]].map(n=>+n.toFixed(3));
}

function driver(t,origin,auth,backend) {
  const db = createTestDriver();
  t.after(()=>db.close());
  let now=Date.now();
  const metrics=[];
  const ids={};
  const engines=[false,true].map(idRanges=>{
    const transport=httpTransport(origin,auth,metrics,{historyDeltas:true,idRanges});
    delete transport.reserveIdBlocks;
    const {liveIds,pullChanges}=transport;
    transport.liveIds=async(...args)=>{
      const result=await liveIds(...args);
      ids.movements=result.movements;
      return result;
    };
    transport.pullChanges=async(...args)=>{
      const result=await pullChanges(...args);
      ids.payments=result.subscription_history?.live_ids;
      return result;
    };
    return new SyncEngine({db,transport,now:()=>now});
  });
  async function cycle(compact,advance,forceReconcile=false) {
    metrics.length=0;
    ids.movements=ids.payments=undefined;
    now+=advance;
    const start=performance.now();
    const report=await engines[Number(compact)].syncNow(1,{forceReconcile});
    const ms=performance.now()-start;
    assert.equal(report.error,null);
    assert.equal(report.hydrated,true);
    assert.equal(report.retried+report.review+report.rejected,0);
    assert.equal(await countOutbox(db),0);
    return ms;
  }
  return {backend,db,metrics,cycle,ids};
}

async function measure(t,client,compact,policy) {
  const {backend,metrics,cycle}=client;
  const samples=[],calls=[];
  const expectedMovements=Array.from({length:size},(_,i)=>i+1).filter(i=>i!==5 && i!==42);
  const expectedPayments=Array.from({length:history},(_,i)=>i+1).filter(i=>i!==3 && i!==78);
  for(let i=0;i<count;i++) {
    samples.push(await cycle(compact,period));
    assert.deepEqual(metrics.map(r=>r.path),["pull_changes","sync_live_ids"]);
    assert.equal(metrics[0].historyIds,history-2);
    assert.equal(metrics[0].historyUnchanged,false);
    // Compare the complete ordered sets outside the timer. PostgreSQL timestamps
    // have variable fractional precision and change the raw HTTP response size.
    assert.deepEqual(client.ids.movements,expectedMovements);
    assert.deepEqual(client.ids.payments,expectedPayments);
    for(const m of metrics) {
      assert.equal(m.ranges,compact ? 3 : undefined);
      if(backend==="D1") assert.equal(m.dbCalls,1);
      calls.push(m);
    }
  }
  const totals={};
  for(const key of ["sent","received",...(backend==="D1"?["queries","read","written","dbCalls"]:[])])
    totals[key]=calls.reduce((sum,r)=>sum+r[key],0);
  const byPath=path=>stats(calls.filter(m=>m.path===path).map(m=>m.elapsedMs));
  const result={backend,compact,policy,count,cycle:stats(samples),payments:byPath("pull_changes"),
    direct:byPath("sync_live_ids"),calls:calls.length,...totals};
  t.diagnostic(JSON.stringify(result));
  return result;
}

// Reproduce the empty movements probe inside pull_changes_delta. Compare
// work, not timing, after the HTTP samples, on the disposable PG connection.
async function auditCursor(t,pg,uid) {
  await pg.asUser(uid,async()=>{
    await pg.db.exec(`prepare lab_probe(bigint,timestamptz,bigint) as select exists(
      select 1 from public.movements where workspace_id=$1 and (updated_at,id)>($2,$3))`);
    try {
      for (const mode of ["force_generic_plan","force_custom_plan"]) {
        await pg.db.exec("set plan_cache_mode="+mode);
        const {rows}=await pg.db.query(`explain (analyze,format json)
          execute lab_probe(1,'2040-01-01T00:00:00Z',0)`);
        const scans=[];
        function visit(node) {
          if(node["Relation Name"]==="movements") {
            scans.push({scan:node["Node Type"],index:node["Index Name"],discarded:node["Rows Removed by Filter"]??0});
          }
          for (const child of node.Plans??[]) visit(child);
        }
        visit(rows[0]["QUERY PLAN"][0].Plan);
        t.diagnostic(JSON.stringify({mode,scans}));
        if(mode==="force_custom_plan") {
          assert.ok(scans.some(s=>s.index && !s.discarded));
        }
      }
    } finally {
      await pg.db.exec("reset plan_cache_mode; deallocate lab_probe");
    }
  });
}

test("100 periodic reconciliations per variant on the same two synthetic ledgers",async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const uid=randomUUID(),auth="Bearer "+randomUUID();
  const d=await server({historyDeltas:true,verify:h=>h===auth?uid:null});
  t.after(d.close);
  for (const lab of [pg,d]) await lab.addMember(1,uid);
  await seedBoth(pg,d,size,history);
  const tx=pg.transportFor(uid);
  await configureHistory(pg,uid,tx,true,true);
  const pgClient=driver(t,await pgListener(t,tx,auth),auth,"PG");
  const d1Client=driver(t,d.origin,auth,"D1");
  const clients=[pgClient,d1Client];
  for(const client of clients) {
    await client.cycle(false,0);
    await client.cycle(false,0);
    assert.equal(client.metrics.at(-1).historyIds,history);
    assert.equal((await client.db.get("select count(*) n from movements")).n,size);
  }
  // Real deletions between checks. Ensure a short sync does not extend the
  // deadline and the full compact check at exactly five minutes sees both gaps.
  for (const client of clients) {
    await client.cycle(true,period-1);
    assert.equal(client.metrics.length,1);
    assert.equal(client.metrics[0].historyUnchanged,true);
  }
  for (const change of ["delete from movements where id in (5,42)",
    "delete from subscription_occurrences where id in (3,78)"]) {
    await pg.admin.exec(change);
    await d.db.prepare(change).run();
  }
  for (const client of clients) {
    await client.cycle(true,1);
    assert.deepEqual(client.metrics.map(m=>m.ranges),[3,3]);
    assert.equal(await client.db.get("select id from movements where id in (5,42)"),null);
    assert.equal(await client.db.get("select id from subscription_occurrences where id in (3,78)"),null);
  }
  const pgBefore=await measure(t,pgClient,false,"original");
  const d1Before=await measure(t,d1Client,false,"original");
  const d1After=await measure(t,d1Client,true,"original");
  await configureReconciliation(pg);
  const pgPolicy=await measure(t,pgClient,false,"set");
  const pgAfter=await measure(t,pgClient,true,"set");
  assert.ok(pgAfter.received<pgPolicy.received/10);
  // Allow small index seeks but reject a second scan of all IDs.
  assert.ok(d1After.read<=d1Before.read+100*count);
  assert.ok(pgAfter.received<pgBefore.received/10 && d1After.received<d1Before.received/10);
  assert.equal(d1After.written,0);
  for (const client of clients) {
    await client.cycle(true,1,true);
    assert.deepEqual(client.metrics.map(m=>m.ranges),[3,3]);
    await client.db.run("delete from subscription_occurrences where id=100");
    await client.cycle(true,period);
    assert.ok(client.metrics.some(m=>m.path==="pull_subscription_occurrences"));
    assert.equal((await client.db.get("select money_cents from subscription_occurrences where id=100")).money_cents,1929);
  }
  await verify(pg,pgClient.db,size-2);
  assert.deepEqual(await computeAccountBalances(d1Client.db,1),await computeAccountBalances(pgClient.db,1));
  await compareLedgers(pg,d,clients,size-2,history-2);
  await auditCursor(t,pg,uid);
});
