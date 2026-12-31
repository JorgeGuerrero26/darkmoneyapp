import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { computeAccountBalances, dashboardRowsInRange, listMovementRecords } = require("../../../lib/offline/movement-store.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
const { DIRECT_MIRRORED_TABLES } = require("../../../lib/offline/schema.ts");
// Repeat the same flows with the default client path and a server without the new RPC.
const fullIds = process.env.DM_SCALE_FULL_IDS === "1";
const samples = 100;
const stamp = "2025-01-01T12:00:00.000123Z";
const migration = name => readFile(new URL("../../../supabase/migrations/" + name, import.meta.url), "utf8");

async function seed(pg, n) {
  await pg.admin.exec(await migration("20261230141000_reserve_id_blocks.sql"));
  await pg.admin.exec(await migration("20261230142000_movement_history_indexes.sql"));
  await pg.admin.exec(`
    INSERT INTO accounts(workspace_id,name,opening_balance) VALUES(1,'synthetic',500.00),(2,'isolated',0);
    INSERT INTO movements(workspace_id,movement_type,status,occurred_at,updated_at,source_account_id,
      destination_account_id,source_amount,destination_amount,description)
    SELECT 1, CASE WHEN i%3=0 THEN 'income' ELSE 'expense' END,
      CASE WHEN i%7=0 THEN 'pending' ELSE 'posted' END,
      '${stamp}'::timestamptz + (i%365)*interval '1 day', '${stamp}',
      CASE WHEN i%3<>0 THEN 1 END, CASE WHEN i%3=0 THEN 1 END,
      CASE WHEN i%3<>0 THEN 1.23 END, CASE WHEN i%3=0 THEN 2.01 END, 'synthetic-'||i
    FROM generate_series(1,${n}) i;
    INSERT INTO movements(workspace_id,movement_type,occurred_at,source_account_id,source_amount)
    VALUES(2,'expense','${stamp}',2,999.99);
    ANALYZE movements;
  `);
}

async function audit(pg, uid) {
  const plans = {};
  for (const [name, sql] of Object.entries({
    delta: `SELECT * FROM movements WHERE workspace_id=1 AND (updated_at,id)>('${stamp}',9000)
      ORDER BY updated_at,id LIMIT 1001`,
    live: "SELECT coalesce(jsonb_agg(id ORDER BY id),'[]'::jsonb) FROM movements WHERE workspace_id=1",
  })) {
    const rows = await pg.asUser(uid, async () => (await pg.db.query(
      "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql)).rows);
    const plan = rows[0]["QUERY PLAN"][0].Plan;
    const scans = [];
    function collect(part) {
      scans.push(part["Index Name"] ?? part["Node Type"]);
      for (const child of part.Plans ?? []) collect(child);
    }
    collect(plan);
    plans[name] = { scans, shared: plan["Shared Hit Blocks"], temp: plan["Temp Written Blocks"] };
  }
  return plans;
}

// Compare every row in bounded pages, without constructing a second full ledger in memory.
async function verify(pg, db, n) {
  let last = 0, count = 0;
  while (count < n) {
    const rows = await db.all("SELECT id,data FROM movements WHERE id>? ORDER BY id LIMIT 1000", [last]);
    const ref = await pg.admin.query(
      "SELECT to_jsonb(m) AS data FROM movements m WHERE workspace_id=1 AND id>$1 ORDER BY id LIMIT 1000", [last]);
    assert.ok(rows.length);
    assert.deepEqual(rows.map(r => JSON.parse(r.data)), ref.rows.map(r => r.data));
    count += rows.length;
    last = rows.at(-1).id;
  }
  assert.equal(count,n);
  assert.equal((await db.get("SELECT count(*) n FROM movements")).n,n);
  const [summary] = (await pg.admin.query(`SELECT count(*)::integer AS n,
    (100*coalesce(sum(destination_amount) FILTER (WHERE status='posted'),0))::integer AS incoming,
    (100*coalesce(sum(source_amount) FILTER (WHERE status='posted'),0))::integer AS outgoing
    FROM movements WHERE workspace_id=1`)).rows;
  assert.equal(summary.n,n);
  assert.deepEqual(await computeAccountBalances(db,1), [{ accountId:1, totalIn:summary.incoming/100,
    totalOut:summary.outgoing/100, currentBalance:(50000+summary.incoming-summary.outgoing)/100 }]);
  assert.equal(await countOutbox(db),0);
  return 50000+summary.incoming-summary.outgoing;
}

for (const size of [10000,50000,100000]) test("synthetic movement mirror "+size, async t => {
  const pg = await createTestServer();
  t.after(pg.close);
  const uid = randomUUID();
  await pg.addMember(1,uid);
  await seed(pg,size);
  if (!fullIds) await pg.admin.exec(await migration("20261231103000_sync_live_ids_since.sql"));
  const plans = await audit(pg,uid);
  const db = createTestDriver();
  t.after(() => db.close());
  const remote = pg.transportFor(uid);
  let pages = 0, tables = 0, requestLive = 0, bytesLive = 0;
  let skipped = 0;
  const transport = {
    ...remote,
    async reserveIdBlocks(ws,counts) {
      return pg.asUser(uid,async () => (await pg.db.query("SELECT public.reserve_id_blocks($1,$2::jsonb) blocks",
        [ws,JSON.stringify(counts)])).rows[0].blocks);
    },
    async pullChanges(ws,cursors,names,limit) {
      pages++;
      tables += names.length;
      return remote.pullChanges(ws,cursors,names,limit);
    },
    async liveIds(ws,names) {
      assert.ok(fullIds);
      const ids = await remote.liveIds(ws,names);
      requestLive++;
      bytesLive += Buffer.byteLength(JSON.stringify(ids));
      return ids;
    },
    async liveIdsSince(ws,names,token) {
      if (fullIds) return null;
      const snapshot = await pg.asUser(uid,async () => (await pg.db.query(
        "SELECT public.sync_live_ids_since($1,$2::text[],$3) r", [ws,names,token])).rows[0].r);
      requestLive++;
      if (snapshot.movements_unchanged) skipped++;
      bytesLive += Buffer.byteLength(JSON.stringify(snapshot.ids));
      return snapshot;
    },
  };
  const timings = {};
  async function timed(name, fn) {
    const start = performance.now();
    const result = await fn();
    (timings[name] ??= []).push(performance.now()-start);
    return result;
  }
  const engine = new SyncEngine({db,transport});
  const cold = await timed("cold",()=>engine.syncNow(1));
  const coldStats = { size, fullIds, plans, coldMs:Math.round(timings.cold[0]), pages, tables, bytesLive, error:cold.error };
  t.diagnostic(JSON.stringify(coldStats));
  assert.equal(cold.error,null);
  assert.ok(cold.hydrated);
  assert.equal(cold.pulledRows,size+1);
  assert.equal(pages,size/1000);
  assert.equal(tables,DIRECT_MIRRORED_TABLES.length+pages-1);
  const opening = await verify(pg,db,size);
  const localPlans = {};
  for (const [name, sql] of Object.entries({
    balance:"SELECT source_account_id,sum(source_cents) FROM movements WHERE workspace_id=1 AND status='posted' AND source_account_id IS NOT NULL GROUP BY 1",
    dedupe:"SELECT data FROM movements WHERE workspace_id=1 AND json_extract(data,'$.client_dedupe_key')='synthetic'",
  })) localPlans[name] = (await db.all("EXPLAIN QUERY PLAN "+sql)).map(row=>row.detail);
  const bytes = async () => (await db.get("pragma page_count")).page_count * (await db.get("pragma page_size")).page_size;
  const sizeBytes = await bytes();
  const range = { from:"2025-01-02T00:00:00Z", until:"2025-01-03T00:00:00Z", postedOnly:true };
  const expectedDay = (await pg.admin.query(
    "SELECT id::integer AS id FROM movements WHERE workspace_id=1 AND status='posted' " +
    "AND occurred_at >= $1 AND occurred_at < $2 ORDER BY occurred_at DESC,id DESC", [range.from,range.until],
  )).rows.map(r=>r.id);
  assert.ok(expectedDay.length > 0);
  for (let i=0; i<samples; i++) {
    const first = await timed("firstRemotePage",()=>remote.pullChanges(1,{},DIRECT_MIRRORED_TABLES,1000));
    assert.equal(first.tables.movements.rows.length,1000);
    const warm = await timed("warm",()=>engine.syncNow(1));
    assert.equal(warm.error,null);
    assert.equal(warm.pulledRows,0);
    const balances = await timed("balance",()=>computeAccountBalances(db,1));
    assert.equal(balances[0].currentBalance,(opening-123*i)/100);
    const page = await timed("history",()=>listMovementRecords(db,1,{},0,50));
    assert.equal(page.data.length,50);
    const day = await timed("day",()=>dashboardRowsInRange(db,1,range));
    assert.deepEqual(day.map(r=>r.id),expectedDay);
    const op = { workspaceId:1, userId:uid, fields:{ description:"synthetic expense", source_account_id:1,
      movement_type:"expense", status:"posted", occurred_at:stamp, source_amount:1.23,client_dedupe_key:"synthetic-"+i } };
    const saved = await timed("save",()=>createMovementLocal(db,op));
    assert.ok(saved);
    assert.equal((await createMovementLocal(db,op)).id,saved.id);
    assert.equal(await countOutbox(db),1);
    const result = await timed("confirm",()=>engine.syncNow(1));
    assert.equal(result.error,null);
    assert.equal(result.applied,1);
    assert.equal(result.retried,0);
    assert.equal(result.rejected,0);
    assert.equal(result.review,0);
    assert.equal(await countOutbox(db),0);
    const resumed = await timed("resume",()=>new SyncEngine({db,transport}).syncNow(1,{forceReconcile:true}));
    assert.equal(resumed.error,null);
    assert.equal(resumed.pulledRows,0);
  }
  assert.equal(skipped,fullIds ? 0 : samples);
  assert.equal(requestLive,samples+1);
  const final = await verify(pg,db,size+samples);
  assert.equal(final,opening-123*samples);
  const latency = {};
  for (const [name,values] of Object.entries(timings)) {
    if (name==="cold") continue;
    assert.equal(values.length,samples);
    values.sort((a,b)=>a-b);
    latency[name] = [((values[49]+values[50])/2).toFixed(3), values[94].toFixed(3)];
  }
  t.diagnostic(JSON.stringify({ size, fullIds, samples, localPlans, sizeBytes, requestLive, skipped, bytesLive, latency, final }));
  // A single remote delete must immediately invalidate the hint on the next foreground sync.
  await pg.admin.exec("DELETE FROM movements WHERE workspace_id=1 AND id=1");
  assert.equal((await engine.syncNow(1,{forceReconcile:true})).error,null);
  assert.equal(skipped,fullIds ? 0 : samples);
  assert.equal(requestLive,samples+2);
  assert.equal(await db.get("SELECT id FROM movements WHERE id=1"),null);
  assert.equal(await verify(pg,db,size+samples-1), final+123);
});
