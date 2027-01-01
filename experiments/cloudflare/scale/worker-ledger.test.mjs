import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { stamp, verify } from "./movement-fixtures.mjs";
import { server } from "../server.mjs";
import { configureHistory, configureReconciliation, httpTransport, pgListener } from "../phase-b/http-control.mjs";
import { seedBoth, compareLedgers } from "./ledger-fixtures.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { createMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
const { computeAccountBalances } = require("../../../lib/offline/movement-store.ts");

const size = 100000;
const history = 10000;
const count = 100;
const revision = "2040-01-01T12:00:00.000001Z";

function stats(values) {
  assert.equal(values.length,count);
  const x = [...values].sort((a,b)=>a-b);
  return [(x[49]+x[50])/2, x[94]].map(n=>+n.toFixed(3));
}

test("100 attached confirmations with 100k movements and 10k payments", t => measure(t,false));
test("100 versioned confirmations with 100k movements and 10k payments", t => measure(t,true));

test("100 partial confirmations with 100k movements and 10k payments", t => measure(t,true,true));

test("100 compact confirmations with 100k movements and 10k payments", t => measure(t,true,true,true));

async function measure(t,historyVersions,historyDeltas=false,idRanges=false) {
  const pg = await createTestServer();
  t.after(pg.close);
  const userId = randomUUID(), auth = "Bearer " + randomUUID();
  const d = await server({historyVersions,historyDeltas,verify:h=>h===auth ? userId : null});
  t.after(d.close);
  for (const lab of [pg,d]) await lab.addMember(1,userId);
  await seedBoth(pg,d,size,history);
  assert.equal((await d.db.prepare("SELECT description FROM movements WHERE id=1").first()).description,"synthetic-1");
  const tx = pg.transportFor(userId);
  await configureHistory(pg,userId,tx,historyVersions,historyDeltas);
  if (idRanges) await configureReconciliation(pg);
  const pgOrigin = await pgListener(t,tx,auth);
  const clients = [];
  for (const [backend,origin] of [["PG",pgOrigin],["D1",d.origin]]) {
    const db = createTestDriver();
    t.after(()=>db.close());
    const metrics = [];
    const transport = httpTransport(origin,auth,metrics,{includeHistory:true,attached:true,historyVersions,historyDeltas,idRanges});
    delete transport.reserveIdBlocks;
    const engine = new SyncEngine({db,transport});
    const full = await engine.syncNow(1);
    assert.equal(full.error,null);
    assert.equal(full.hydrated,true);
    assert.equal((await db.get("SELECT count(*) n FROM movements")).n,size);
    assert.equal((await db.get("SELECT count(*) n FROM subscription_occurrences")).n,history);
    // A paginated cold start cannot certify a complete snapshot. Warm both
    // clients once and exclude this first comparison from both samples.
    const warm = await engine.syncNow(1);
    assert.equal(warm.error,null);
    assert.equal(metrics.at(-1).historyIds,history);
    if (historyVersions) assert.equal(metrics.at(-1).historyUnchanged,false);
    metrics.length = 0;
    clients.push({backend,db,engine,metrics,save:[],confirm:[]});
  }
  const opening = await verify(pg,clients[0].db,size);
  for (let i=0; i<count; i++) {
    if (i === 50) {
      for (const change of [`UPDATE subscription_occurrences SET expected_amount='19.36',updated_at='${revision}' WHERE id=1`,
        "DELETE FROM subscription_occurrences WHERE id=2"]) {
        await pg.admin.exec(change);
        await d.db.prepare(change).run();
      }
    }
    const input = { workspaceId:1,userId,fields:{movement_type:"expense",status:"posted",
      source_account_id:1,source_amount:1.23,occurred_at:stamp,description:"fixture-"+i,client_dedupe_key:"attached-"+i} };
    for (const client of i%2 ? [...clients].reverse() : clients) {
      const { db,engine,metrics } = client;
      const start = performance.now();
      const saved = await createMovementLocal(db,input);
      client.save.push(performance.now()-start);
      assert.ok(saved);
      assert.equal((await createMovementLocal(db,input)).id,saved.id);
      const from = performance.now();
      const report = await engine.syncNow(1);
      client.confirm.push(performance.now()-from);
      assert.equal(report.error,null);
      assert.equal(report.applied,1);
      assert.equal(report.retried+report.review+report.rejected,0);
      assert.equal(await countOutbox(db),0);
      assert.equal(metrics.length,i+1);
      assert.equal(metrics.at(-1).path,"push_and_pull");
      const sample = metrics.at(-1);
      const reuse = historyVersions && i!==50;
      assert.equal(sample.historyIds,reuse || historyDeltas ? undefined : i<50 ? history : history-1);
      assert.equal(sample.historyChanged,historyDeltas && i===50 ? 1 : undefined);
      assert.equal(sample.historyDeleted,historyDeltas && i===50 ? 1 : undefined);
      if (historyVersions) assert.equal(sample.historyUnchanged,reuse);
      if (client.backend === "D1") {
        assert.equal(sample.dbCalls,1);
        if (reuse || historyDeltas) assert.ok(sample.read<1000,String(sample.read));
      }
      if (i===50) {
        assert.equal((await db.get("SELECT money_cents FROM subscription_occurrences WHERE id=1")).money_cents,1936);
        assert.equal(await db.get("SELECT id FROM subscription_occurrences WHERE id=2"),null);
      }
    }
  }
  for (const {backend,db,metrics,save,confirm} of clients) {
    const [account] = await computeAccountBalances(db,1);
    assert.equal(account.currentBalance,(opening-123*count)/100);
    const totals = {};
    for (const key of ["sent","received",...(backend==="D1"?["queries","read","written","dbCalls"]:[])]) {
      totals[key] = metrics.reduce((sum,row)=>sum+row[key],0);
    }
    const ids = metrics.reduce((sum,row)=>sum+(row.historyIds ?? 0),0);
    const reused = metrics.filter(row=>row.historyUnchanged).length;
    assert.equal(reused,historyVersions ? count-1 : 0);
    t.diagnostic(JSON.stringify({backend,count,historyVersions,historyDeltas,idRanges,ids,reused,save:stats(save),confirm:stats(confirm),...totals}));
  }
  await compareLedgers(pg,d,clients,size+count,history-1);
}
