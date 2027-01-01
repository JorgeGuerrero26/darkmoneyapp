import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { seed, stamp, verify } from "./movement-fixtures.mjs";
import { server } from "../server.mjs";
import { configureHistory, httpTransport, pgListener } from "../phase-b/http-control.mjs";
import { decimal, utc } from "../values.mjs";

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

async function seedBoth(pg,d) {
  await seed(pg,size);
  // Same three-way income/expense mix, every seventh row pending, and a foreign workspace.
  await d.db.prepare(`INSERT INTO accounts(workspace_id,name,opening_balance)
    VALUES(1,'synthetic','500.00'),(2,'isolated','0.00')`).run();
  for (let start = 1; start <= size; start += 5000) {
    await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT CAST(? AS INTEGER) UNION ALL SELECT i+1 FROM seq WHERE i<?)
      INSERT INTO movements(workspace_id,movement_type,status,occurred_at,updated_at,source_account_id,
        destination_account_id,source_amount,destination_amount,description)
      SELECT 1,CASE WHEN i%3=0 THEN 'income' ELSE 'expense' END,
        CASE WHEN i%7=0 THEN 'pending' ELSE 'posted' END,
        date('2025-01-01','+'||(i%365)||' days')||'T12:00:00.000123Z',?,
        CASE WHEN i%3<>0 THEN 1 END,CASE WHEN i%3=0 THEN 1 END,
        CASE WHEN i%3<>0 THEN '1.23' END,CASE WHEN i%3=0 THEN '2.01' END,'synthetic-'||i FROM seq`)
      .bind(start,Math.min(size,start+4999),stamp).run();
  }
  await d.db.prepare(`INSERT INTO movements(workspace_id,movement_type,occurred_at,source_account_id,source_amount)
    VALUES(2,'expense',?,2,'999.99')`).bind(stamp).run();
  await pg.admin.exec(`INSERT INTO subscriptions(workspace_id) SELECT 1 FROM generate_series(1,100);
    INSERT INTO subscriptions(workspace_id) VALUES(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1+(i-1)%100,date '2024-01-01'+i,19.29 FROM generate_series(1,${history}) i;
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(101,'2024-01-01',999.99);`);
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<101)
    INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
      SELECT CASE WHEN i=101 THEN 2 ELSE 1 END,'fixture-'||i,'19.29','monthly','2024-01-01' FROM seq`).run();
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1+(i-1)%100,date('2024-01-01','+'||i||' days'),'19.29' FROM seq`).bind(history).run();
  await d.db.prepare(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    VALUES(101,'2024-01-01','999.99')`).run();
}

function stats(values) {
  assert.equal(values.length,count);
  const x = [...values].sort((a,b)=>a-b);
  return [(x[49]+x[50])/2, x[94]].map(n=>+n.toFixed(3));
}

function movement(row) {
  const money = v => v == null ? null : decimal(v,2);
  return [row.id,row.workspace_id,row.movement_type,row.status,utc(row.occurred_at),
    row.source_account_id,row.destination_account_id,money(row.source_amount),money(row.destination_amount),
    row.description,row.client_dedupe_key];
}

// Compare bounded pages from both servers and both local stores. Keep unpopulated
// fields and server-managed timestamps out of the cross-engine comparison.
async function compareLedgers(pg,d,clients) {
  let last = 0, n = 0;
  while (true) {
    const query = `SELECT * FROM movements WHERE workspace_id=1 AND id>${last} ORDER BY id LIMIT 1000`;
    const reference = (await pg.admin.query("SELECT to_jsonb(m) AS data FROM (" + query + ") m")).rows.map(r=>movement(r.data));
    const match = rows => {
      assert.equal(rows.length,reference.length);
      for (const [i,row] of rows.entries()) assert.deepEqual(row,reference[i]);
    };
    match((await d.db.prepare(query).all()).results.map(movement));
    for (const {db} of clients) {
      const rows = await db.all("SELECT data FROM movements WHERE id>? ORDER BY id LIMIT 1000",[last]);
      match(rows.map(r=>movement(JSON.parse(r.data))));
    }
    n += reference.length;
    if (reference.length < 1000) break;
    last = reference.at(-1)[0];
    assert.ok(Number.isSafeInteger(last));
  }
  assert.equal(n,size+count);
  const query = "SELECT id,subscription_id,expected_amount FROM subscription_occurrences WHERE subscription_id<=100 ORDER BY id";
  const payment = r => [r.id,r.subscription_id,decimal(r.expected_amount,2)];
  const payments = (await pg.admin.query(query)).rows.map(payment);
  assert.equal(payments.length,history-1);
  assert.deepEqual((await d.db.prepare(query).all()).results.map(payment),payments);
  for (const {db} of clients) {
    const rows = await db.all("SELECT data FROM subscription_occurrences ORDER BY id");
    assert.deepEqual(rows.map(row=>payment(JSON.parse(row.data))),payments);
  }
}

test("100 attached confirmations with 100k movements and 10k payments", t => measure(t,false));
test("100 versioned confirmations with 100k movements and 10k payments", t => measure(t,true));

test("100 partial confirmations with 100k movements and 10k payments", t => measure(t,true,true));

async function measure(t,historyVersions,historyDeltas=false) {
  const pg = await createTestServer();
  t.after(pg.close);
  const userId = randomUUID(), auth = "Bearer " + randomUUID();
  const d = await server({historyVersions,historyDeltas,verify:h=>h===auth ? userId : null});
  t.after(d.close);
  for (const lab of [pg,d]) await lab.addMember(1,userId);
  await seedBoth(pg,d);
  assert.equal((await d.db.prepare("SELECT description FROM movements WHERE id=1").first()).description,"synthetic-1");
  const tx = pg.transportFor(userId);
  await configureHistory(pg,userId,tx,historyVersions,historyDeltas);
  const pgOrigin = await pgListener(t,tx,auth);
  const clients = [];
  for (const [backend,origin] of [["PG",pgOrigin],["D1",d.origin]]) {
    const db = createTestDriver();
    t.after(()=>db.close());
    const metrics = [];
    const transport = httpTransport(origin,auth,metrics,{includeHistory:true,attached:true,historyVersions,historyDeltas});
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
    t.diagnostic(JSON.stringify({backend,count,historyVersions,historyDeltas,ids,reused,save:stats(save),confirm:stats(confirm),...totals}));
  }
  await compareLedgers(pg,d,clients);
}
