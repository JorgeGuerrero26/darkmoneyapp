import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { server } from "../server.mjs";
import { pgListener, httpTransport } from "./http-control.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { computeAccountBalances, listMovementRecords } = require("../../../lib/offline/movement-store.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");

const N = 100;
test("paired local sample on the same offline engine, without mobile network or native render", t => measure(t,false));
test("paired HTTP sample with identical loopback transport and synthetic authorization", t => measure(t,true));

test("paired HTTP sample with grouped reservations on both engines", t => measure(t,true,true));

test("paired HTTP sample with joined history and grouped IDs on both engines", t => measure(t,true,true,true));

test("paired HTTP sample with attached changes on both engines", t => measure(t,true,true,true,true));

// The calls are sequential. Reject changes in the cycle
// before attributing its remaining wall time to work outside the HTTP transport.
function recordConfirmation(measurements, calls, confirmationPaths) {
  assert.deepEqual(calls.map(c => c.path), confirmationPaths);
  let remaining = measurements.confirm.at(-1);
  for (const { path, elapsedMs } of calls) {
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
    (measurements[path] ??= []).push(elapsedMs);
    remaining -= elapsedMs;
  }
  assert.ok(remaining >= 0);
  (measurements.outsideHttp ??= []).push(remaining);
}

async function measure(t,http,grouped = false,joined = false,attached = false) {
  const confirmationPaths = attached ? ["push_and_pull"] : ["push_batch","pull_changes"];
  if (!joined) confirmationPaths.push("pull_subscription_occurrences");
  const pg = await createTestServer();
  t.after(pg.close);
  const userId = randomUUID();
  const authorization = "Bearer " + randomUUID();
  const d = await server(http ? { verify: h => h === authorization ? userId : null } : {});
  t.after(d.close);
  const pgMetrics = [];
  const pgTransport = pg.transportFor(userId);
  if (grouped) {
    const migration = new URL("../../../supabase/migrations/20261230141000_reserve_id_blocks.sql",import.meta.url);
    await pg.admin.exec(await readFile(migration,"utf8"));
    pgTransport.reserveIdBlocks = (ws,counts) => pg.asUser(userId,async () =>
      (await pg.db.query("select public.reserve_id_blocks($1,$2::jsonb) blocks",[ws,JSON.stringify(counts)])).rows[0].blocks);
  }
  if (joined) {
    const migration = new URL("../../../supabase/migrations/20261231160000_pull_changes_delta.sql",import.meta.url);
    await pg.admin.exec(await readFile(migration,"utf8"));
    pgTransport.pullWithHistory = (ws,cursors,tables,limit) => pg.asUser(userId,async () =>
      (await pg.db.query("select public.pull_changes_delta($1,$2::jsonb,$3::text[],$4,true) as result",
        [ws,JSON.stringify(cursors),tables,limit])).rows[0].result);
  }
  const localPG = http && await pgListener(t,pgTransport,authorization);
  const stamp = "2024-02-29T12:00:00.000000Z";
  const seed = "INSERT INTO accounts(workspace_id,name,opening_balance) VALUES(1,'fixture',1000)";
  const rows = `INSERT INTO movements(workspace_id,movement_type,occurred_at,source_account_id,source_amount,description)
    SELECT 1,'expense','${stamp}',1,'1.00','fixture' `;
  await pg.admin.exec(seed + ";" + rows + "FROM generate_series(1,100)");
  await d.db.prepare(seed).run();
  await d.db.prepare("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<100) " + rows + "FROM seq").run();
  const clients = [];
  for (const [backend, lab] of [["PG",pg],["D1",d]]) {
    await lab.addMember(1,userId);
    const metrics = lab === pg ? pgMetrics : d.metrics;
    const transport = http
      ? httpTransport(lab === pg ? localPG : d.origin,authorization,metrics,{includeHistory:joined || undefined,attached})
      : lab.transportFor(userId);
    if (!grouped) delete transport.reserveIdBlocks;
    const db = createTestDriver();
    const engine = new SyncEngine({db,transport});
    assert.equal((await engine.syncNow(1)).error,null);
    t.after(() => db.close());
    clients.push({backend,db,transport,engine,metrics,measurements:{},retries:0,errors:0});
  }
  d.metrics.length = pgMetrics.length = 0;
  for (let i=0; i<N; i++) {
    for (const client of i % 2 ? [...clients].reverse() : clients) {
      const { transport, engine, db, measurements } = client;
      async function time(name, fn) {
        const start = performance.now();
        const value = await fn();
        (measurements[name] ??= []).push(performance.now() - start);
        if (value?.error) client.errors++;
        client.retries += value?.retried ?? 0;
        return value;
      }
      const fresh = createTestDriver();
      const full = await time("cold",() => new SyncEngine({db:fresh,transport}).syncNow(1));
      assert.ok(full.hydrated && !full.error);
      assert.equal((await computeAccountBalances(fresh,1))[0].currentBalance,900-i);
      const pool = await fresh.all("select table_name,count(distinct id) n from id_pool where workspace_id = 1 group by table_name");
      assert.equal(pool.length,14);
      assert.ok(pool.every(row=>row.n===200));
      await fresh.close();
      assert.equal((await time("warm",() => engine.syncNow(1))).pulledRows,0);
      assert.equal((await time("dashboard",() => computeAccountBalances(db,1)))[0].currentBalance,900-i);
      assert.equal((await time("history",() => listMovementRecords(db,1,{},0,50))).data.length,50);
      const saved = await time("local", () => createMovementLocal(db,{ userId, workspaceId:1, nowIso:stamp,
        fields:{ movement_type:"expense", occurred_at:stamp, description:"fixture", status:"posted",
          source_account_id:1, source_amount:1 } }));
      assert.ok(saved);
      const beforeConfirm = client.metrics.length;
      assert.equal((await time("confirm",() => engine.syncNow(1))).applied,1);
      const calls = client.metrics.slice(beforeConfirm);
      if (http) recordConfirmation(measurements, calls, confirmationPaths);
      if (client.backend === "D1") {
        assert.deepEqual(calls.map(c=>c.path),confirmationPaths);
        assert.ok(calls.every(c=>c.dbCalls === 1));
      }
      assert.equal(await countOutbox(db),0);
      assert.equal((await time("resume",() => new SyncEngine({db,transport}).syncNow(1))).error,null);
    }
  }
  for (const client of clients) {
    assert.equal((await computeAccountBalances(client.db,1))[0].currentBalance,800);
    const summary = { backend:client.backend, grouped, joined, attached, n:N, errors:client.errors, retries:client.retries };
    for (const [name,x] of Object.entries(client.measurements)) {
      assert.equal(x.length,N,name);
      x.sort((a,b) => a-b);
      summary[name] = [((x[49]+x[50])/2).toFixed(3),x[94].toFixed(3)];
    }
    if (http) {
      // Means can be added across these stages. Separate p95s cannot.
      summary.confirmMeanMs = {};
      for (const name of ["confirm", ...confirmationPaths, "outsideHttp"]) {
        const total = client.measurements[name].reduce((sum, ms) => sum + ms, 0);
        summary.confirmMeanMs[name] = (total / N).toFixed(3);
      }
    }
    t.diagnostic(JSON.stringify(summary));
    assert.equal(client.errors+client.retries,0);
  }
  // Conciliar todas las filas remotas, además del saldo en las dos bases SQLite.
  const ledger = "SELECT id,workspace_id,source_account_id,source_amount,movement_type,status FROM movements ORDER BY id";
  const normalize = rows => rows.map(row => [
    String(row.id), String(row.workspace_id), String(row.source_account_id),
    String(row.source_amount), row.movement_type, row.status,
  ]);
  const reference = normalize((await pg.admin.query(ledger)).rows);
  const actual = normalize((await d.db.prepare(ledger).all()).results);
  assert.equal(reference.length,100 + N);
  assert.ok(reference.every(row=>row[3]==="1.00"));
  assert.equal(new Set(actual.map(r=>r[0])).size,100 + N);
  assert.deepEqual(actual, reference);
  function report(backend,metrics,keys) {
    const totals = { backend,requests:metrics.length,paths:{} };
    for (const item of metrics) totals.paths[item.path] = (totals.paths[item.path] ?? 0) + 1;
    for (const key of keys) totals[key] = metrics.reduce((sum,m) => sum+m[key],0);
    if (backend === "D1") {
      totals.dbCallsByPath = {};
      for (const {path,dbCalls} of metrics) {
        assert.ok(Number.isSafeInteger(dbCalls) && dbCalls > 0);
        totals.dbCallsByPath[path] = (totals.dbCallsByPath[path] ?? 0) + dbCalls;
      }
    }
    t.diagnostic(JSON.stringify(totals));
    return totals.paths;
  }
  const paths = report("D1",d.metrics,["dbCalls","queries","read","written","sent","received"]);
  if (http) assert.deepEqual(report("PG",pgMetrics,["sent","received"]),paths);
  assert.equal(paths.pull_subscription_occurrences,joined ? N : 4*N);
  assert.equal(paths.push_and_pull ?? 0, attached ? N : 0);
  assert.equal(paths.pull_changes,attached ? 3*N : 4*N);
  assert.equal(paths.reserve_ids ?? 0,grouped ? 0 : N * 14);
  assert.equal(paths.reserve_id_blocks ?? 0,grouped ? N : 0);
}
