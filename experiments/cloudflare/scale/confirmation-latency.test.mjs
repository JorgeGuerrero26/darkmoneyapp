import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { server } from "../server.mjs";
import { configureHistory, configureReconciliation, httpTransport, pgListener } from "../phase-b/http-control.mjs";
import { compareLedgers, seedBoth } from "./ledger-fixtures.mjs";
import { verify } from "./movement-fixtures.mjs";
import { browserSamples } from "./timed-browser.mjs";

const require=createRequire(import.meta.url);
const {createTestDriver}=require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const {SyncEngine}=require("../../../lib/offline/sync-engine.ts");
const {createMovementLocal}=require("../../../lib/offline/movement-writes.ts");
const {movementInputToFields}=require("../../../lib/offline/movement-fields.ts");
const {countOutbox}=require("../../../lib/offline/outbox.ts");
const {computeAccountBalances}=require("../../../lib/offline/movement-store.ts");
const count=100,size=100000,history=10000;

function stats(series) {
  assert.equal(series.length,count);
  assert.ok(series.every(Number.isFinite));
  const sorted=[...series].sort((a,b)=>a-b);
  return [(sorted[49]+sorted[50])/2,sorted[94]].map(n=>+n.toFixed(3));
}

function report(t,client,backend,version,samples) {
  const rows=samples.map(({timing,...s})=>{
    const {serviceMs,dbMs,identityMs=0}=timing;
    // The Worker clock has millisecond granularity. Keep residuals signed.
    assert.ok(serviceMs>=0 && dbMs>=0 && identityMs>=0 && serviceMs+0.01>=dbMs+identityMs);
    assert.ok(Math.abs(s.confirm-s.before-s.arrival-s.decode-s.after-(s.adapter??0))<0.01);
    return {...s,...timing,outside:s.arrival-serviceMs,otherService:serviceMs-dbMs-identityMs};
  });
  const metrics=Object.fromEntries(Object.keys(rows[0]).map(key=>[key,stats(rows.map(r=>r[key]))]));
  t.diagnostic(JSON.stringify({client,backend,version,count,...metrics}));
}

async function nodeClient(t,backend,origin,auth) {
  const db=createTestDriver();
  t.after(()=>db.close());
  const metrics=[];
  const transport=httpTransport(origin,auth,metrics,{historyDeltas:true,idRanges:true,attached:true,compactConfirm:true});
  // The PGlite transport exposes the per-table reservation RPC. Use the
  // same initialization on both clients, as in confirmation-probe.test.mjs.
  delete transport.reserveIdBlocks;
  const clock={};
  const engine=new SyncEngine({db,transport:{...transport,async pushMovementAndPull(...args) {
    clock.sent=performance.now();
    const reply=await transport.pushMovementAndPull(...args);
    clock.returned=performance.now();
    return reply;
  }}});
  for(let i=0;i<2;i++) assert.equal((await engine.syncNow(1)).error,null);
  assert.equal((await db.get("select count(*) n from id_pool where workspace_id=1 and table_name='movements'")).n,200);
  async function sample(input) {
    metrics.length=0;
    const payload={userId:input.userId,workspaceId:1,fields:movementInputToFields(input)};
    const start=performance.now();
    const saved=await createMovementLocal(db,payload);
    const stored=performance.now();
    assert.ok(saved);
    const push=performance.now();
    const cycle=await engine.syncNow(1);
    const end=performance.now();
    assert.equal(cycle.error,null);
    assert.equal(cycle.applied,1);
    assert.equal(cycle.rejected+cycle.retried+cycle.review,0);
    assert.equal(await countOutbox(db),0);
    assert.deepEqual(metrics.map(m=>m.path),["push_and_pull"]);
    const m=metrics[0];
    assert.ok(m.compact && m.echo && m.historyUnchanged);
    return {save:stored-start,confirm:end-push,before:clock.sent-push,after:end-clock.returned,
      arrival:m.arrivalMs,decode:m.decodeMs,adapter:clock.returned-clock.sent-m.elapsedMs,timing:m.timing};
  }
  return {db,transport,origin,engine,backend,sample};
}

test("trace 100 synthetic confirmations per engine from SQLite and two isolated browser queues",async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const userId=randomUUID(),auth="Bearer "+randomUUID();
  const d=await server({profile:true,historyDeltas:true,combinedPages:true,verify:h=>h===auth?userId:null});
  t.after(d.close);
  for(const lab of [pg,d]) await lab.addMember(1,userId);
  await seedBoth(pg,d,size,history);
  const tx=pg.transportFor(userId);
  await configureHistory(pg,userId,tx,true,true);
  await configureReconciliation(pg);
  const pgOrigin=await pgListener(t,tx,auth,{profile:true});
  const clients=[await nodeClient(t,"PG",pgOrigin,auth),await nodeClient(t,"D1",d.origin,auth)];
  let expected=await verify(pg,clients[0].db,size);
  for(const channel of ["sqlite","chrome","msedge"]) {
    const inputs=Array.from({length:count},(_,i)=>({userId,workspaceId:1,dedupeKey:randomUUID(),
      status:"posted",movementType:"expense",occurredAt:"2025-01-01T12:00:00Z",description:channel+"-"+i,
      sourceAccountId:1,sourceAmount:(100+i)/100,destinationAccountId:null,destinationAmount:null}));
    let samples=[[],[]],version=process.version;
    if(channel==="sqlite") {
      for(const [i,input] of inputs.entries()) {
        for(const j of i%2?[1,0]:[0,1]) samples[j].push(await clients[j].sample(input));
      }
    } else {
      ({samples,version}=await browserSamples(channel,clients,auth,inputs));
    }
    expected-=14950;
    for(const [i,c] of clients.entries()) {
      report(t,channel,c.backend,version,samples[i]);
      // Pull the browser writes into each independent SQLite mirror outside the timer.
      const cycle=await c.engine.syncNow(1);
      assert.equal(cycle.error,null);
      assert.equal(await countOutbox(c.db),0);
      assert.equal((await computeAccountBalances(c.db,1))[0].currentBalance,expected/100);
    }
  }
  await compareLedgers(pg,d,clients,size+3*count,history);
});
