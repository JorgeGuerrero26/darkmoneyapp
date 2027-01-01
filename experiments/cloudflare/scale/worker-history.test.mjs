import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { server } from "../server.mjs";
import { configureHistory, httpTransport, pgListener } from "../phase-b/http-control.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");

test("100 paired stable reads, edits, deletions, expirations and revocations with versioned history", t => measure(t,false));
test("100 paired stable reads, edits, deletions, expirations and revocations with partial payments", t => measure(t,true));

async function measure(t,historyDeltas) {
  const pg = await createTestServer();
  t.after(pg.close);
  const user = randomUUID(), auth = "Bearer "+randomUUID();
  const d = await server({historyVersions:true,historyDeltas,verify:h=>h===auth ? user : null});
  t.after(d.close);
  for (const lab of [pg,d]) await lab.addMember(1,user);
  await pg.admin.exec(`INSERT INTO subscriptions(workspace_id) VALUES(1),(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1,date '2025-01-01'+i,19.29 FROM generate_series(1,10000) i;`);
  await d.db.prepare(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'visible','19.29','monthly','2025-01-01'),(2,'other','99.99','monthly','2025-01-01')`).run();
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<10000)
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    SELECT 1,date('2025-01-01','+'||i||' days'),'19.29' FROM seq`).run();
  const both = async sql=>{
    await pg.admin.exec(sql);
    await d.db.prepare(sql).run();
  };
  await both("INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(2,'2024-01-01','99.99')");
  const tx = pg.transportFor(user);
  await configureHistory(pg,user,tx,true,historyDeltas);
  const pgOrigin = await pgListener(t,tx,auth);
  const clients = [];
  let now = Date.now();
  for (const [backend,origin] of [["PG",pgOrigin],["D1",d.origin]]) {
    const db = createTestDriver();
    t.after(()=>db.close());
    const metrics = [];
    const transport = httpTransport(origin,auth,metrics,{historyVersions:true,historyDeltas});
    delete transport.reserveIdBlocks;
    const engine = new SyncEngine({db,transport,now:()=>now});
    for (let i=0;i<2;i++) assert.equal((await engine.syncNow(1)).error,null);
    assert.equal(metrics.at(-1).historyIds,10000);
    metrics.length=0;
    clients.push({db,engine,backend,metrics});
  }
  let payments = 10000, cents = 1929;
  for (const action of ["stable","edit","delete","expire","revoke"]) {
    if (action==="revoke") await both("DELETE FROM workspace_members WHERE workspace_id=1");
    for (const c of clients) { c.metrics.length=0; c.times=[]; }
    for (let i=0;i<100;i++) {
      if (action==="edit") {
        cents+=7;
        // Do not touch the cursor. Both databases must advance it themselves.
        await both(`UPDATE subscription_occurrences SET expected_amount='${(cents/100).toFixed(2)}' WHERE id=1`);
      } else if (action==="delete") {
        await both("DELETE FROM subscription_occurrences WHERE id="+(i+2));
        payments--;
      } else if (action==="expire") now+=300000;
      for (const c of i%2 ? [...clients].reverse() : clients) {
        const {db,metrics,engine} = c;
        const before = metrics.length;
        const start = performance.now();
        const report = await engine.syncNow(1);
        c.times.push(performance.now()-start);
        if (action==="revoke") {
          assert.match(report.error,/local status 403/);
          assert.equal(metrics.length,before);
          assert.equal(report.pulledRows,0);
          continue;
        }
        assert.equal(report.error,null);
        assert.equal(report.rejected+report.retried+report.review,0);
        assert.equal(metrics[before].path,"pull_changes");
        assert.equal(metrics[before].historyUnchanged,action==="stable");
        const partial = historyDeltas && (action==="edit" || action==="delete");
        assert.equal(metrics[before].historyIds,partial || action==="stable" ? undefined : payments);
        assert.equal(metrics[before].historyChanged,partial ? Number(action==="edit") : undefined);
        assert.equal(metrics[before].historyDeleted,partial ? Number(action==="delete") : undefined);
        if (partial && c.backend==="D1") {
          assert.equal(metrics[before].dbCalls,1);
          assert.ok(metrics[before].read<1000,String(metrics[before].read));
        }
        assert.equal(metrics.length-before,action==="expire" ? 2 : 1);
        if (action==="expire") assert.equal(metrics.at(-1).path,"sync_live_ids");
        assert.equal((await db.get("SELECT money_cents FROM subscription_occurrences WHERE id=1")).money_cents,cents);
        const summary = await db.get("SELECT count(*) n,sum(money_cents) total FROM subscription_occurrences");
        assert.equal(summary.n,payments);
        assert.equal(summary.total,(payments-1)*1929+cents);
        assert.equal(await countOutbox(db),0);
      }
    }
    for (const {backend,db,metrics,times} of clients) {
      const keys = (await db.all("SELECT id FROM subscription_occurrences ORDER BY id")).map(r=>r.id);
      assert.deepEqual(keys,[1,...Array.from({length:payments-1},(_,i)=>10002-payments+i)]);
      assert.equal(times.length,100);
      times.sort((a,b)=>a-b);
      t.diagnostic(JSON.stringify({backend,action,historyDeltas,n:100,median:+((times[49]+times[50])/2).toFixed(3),
        p95:+times[94].toFixed(3),received:metrics.reduce((n,m)=>n+m.received,0),
        ids:metrics.reduce((n,m)=>n+(m.historyIds ?? 0),0),
        read:backend==="D1" && action!=="revoke" ? metrics.reduce((n,m)=>n+m.read,0) : undefined}));
    }
  }
  // Payment changes during revocation cannot be hidden by a stale local proof.
  await both("UPDATE subscription_occurrences SET expected_amount='26.36' WHERE id=1");
  for (const lab of [pg,d]) await lab.addMember(1,user);
  for (const c of clients) {
    assert.equal((await c.engine.syncNow(1)).error,null);
    assert.equal((await c.db.get("SELECT money_cents FROM subscription_occurrences WHERE id=1")).money_cents,2636);
  }
}
