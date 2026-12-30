import test from "node:test";
import assert from "node:assert/strict";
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

async function measure(t,http) {
  const pg = await createTestServer();
  t.after(pg.close);
  const userId = randomUUID();
  const authorization = "Bearer " + randomUUID();
  const d = await server(http ? { verify: h => h === authorization ? userId : null } : {});
  t.after(d.close);
  const pgMetrics = [];
  const localPG = http && await pgListener(t,pg.transportFor(userId),authorization);
  const stamp = "2024-02-29T12:00:00.000000Z";
  const seed = "INSERT INTO accounts(workspace_id,name,opening_balance) VALUES(1,'fixture',1000)";
  const rows = `INSERT INTO movements(workspace_id,movement_type,occurred_at,source_account_id,source_amount,description)
    SELECT 1,'expense','${stamp}',1,1,'fixture' `;
  await pg.admin.exec(seed + ";" + rows + "FROM generate_series(1,100)");
  await d.db.prepare(seed).run();
  await d.db.prepare("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<100) " + rows + "FROM seq").run();
  const clients = [];
  for (const [backend, lab] of [["PG",pg],["D1",d]]) {
    await lab.addMember(1,userId);
    const transport = http
      ? httpTransport(lab === pg ? localPG : d.origin,authorization,lab === pg ? pgMetrics : d.metrics)
      : lab.transportFor(userId);
    const db = createTestDriver();
    const engine = new SyncEngine({db,transport});
    assert.equal((await engine.syncNow(1)).error,null);
    t.after(() => db.close());
    clients.push({backend,db,transport,engine,measurements:{},retries:0,errors:0});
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
      await fresh.close();
      assert.equal((await time("warm",() => engine.syncNow(1))).pulledRows,0);
      assert.equal((await time("dashboard",() => computeAccountBalances(db,1)))[0].currentBalance,900-i);
      assert.equal((await time("history",() => listMovementRecords(db,1,{},0,50))).data.length,50);
      const saved = await time("local", () => createMovementLocal(db,{ userId, workspaceId:1, nowIso:stamp,
        fields:{ movement_type:"expense", occurred_at:stamp, description:"fixture", status:"posted",
          source_account_id:1, source_amount:1 } }));
      assert.ok(saved);
      assert.equal((await time("confirm",() => engine.syncNow(1))).applied,1);
      assert.equal(await countOutbox(db),0);
      assert.equal((await time("resume",() => new SyncEngine({db,transport}).syncNow(1))).error,null);
    }
  }
  for (const client of clients) {
    assert.equal((await computeAccountBalances(client.db,1))[0].currentBalance,800);
    const summary = { backend:client.backend, n:N, errors:client.errors, retries:client.retries };
    for (const [name,x] of Object.entries(client.measurements)) {
      x.sort((a,b) => a-b);
      summary[name] = [((x[49]+x[50])/2).toFixed(3),x[94].toFixed(3)];
    }
    t.diagnostic(JSON.stringify(summary));
    assert.equal(client.errors+client.retries,0);
  }
  function report(backend,metrics,keys) {
    const totals = { backend,requests:metrics.length,paths:{} };
    for (const item of metrics) totals.paths[item.path] = (totals.paths[item.path] ?? 0) + 1;
    for (const key of keys) totals[key] = metrics.reduce((sum,m) => sum+m[key],0);
    t.diagnostic(JSON.stringify(totals));
    return totals.paths;
  }
  const paths = report("D1",d.metrics,["queries","read","written","sent","received"]);
  if (http) assert.deepEqual(report("PG",pgMetrics,["sent","received"]),paths);
}
