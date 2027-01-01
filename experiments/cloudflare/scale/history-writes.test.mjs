import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { seed, verify } from "./movement-fixtures.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { OfflineRuntime } = require("../../../lib/offline/runtime.ts");
const { migrate } = require("../../../lib/offline/schema.ts");
const tables = ["recurring_income_occurrences", "subscription_occurrences"];

function stats(samples) {
  const sorted = [...samples].sort((a,b) => a-b);
  assert.equal(sorted.length, 100);
  return [(sorted[49]+sorted[50])/2, sorted[94]].map(ms => +ms.toFixed(3));
}

test("edit, void and delete with 10k income and 10k subscription occurrences", async t => {
  const pg = await createTestServer();
  t.after(pg.close);
  const userId = randomUUID();
  await pg.addMember(1, userId);
  await seed(pg, 10000);
  await pg.admin.exec(`
    insert into recurring_income(workspace_id,name) values (1,'fixture');
    insert into recurring_income_occurrences
      (workspace_id,recurring_income_id,expected_date,amount,currency_code,status,movement_id)
      select 1,1,date '2024-01-01'+i,1.2345,'PEN','on_time',
        case when i>1500 and i%3=0 then i end from generate_series(1,10000) i;
    insert into subscriptions(workspace_id) values (1);
    insert into subscription_occurrences(subscription_id,due_date,expected_amount,movement_id)
      select 1,date '2024-01-01'+i,19.29,
        case when i>1500 and i%3<>0 then i end from generate_series(1,10000) i;
  `);
  const db = createTestDriver();
  const runtime = new OfflineRuntime({
    isAvailable: () => true, openDriver: async () => db,
    transport: pg.transportFor(userId), writeDebounceMs: 60000,
  });
  t.after(() => runtime.configure({ enabled: false, userId: null, workspaceId: null }));
  runtime.setOnline(false);
  await runtime.configure({ enabled: true, userId, workspaceId: 1 });
  assert.equal((await runtime.requestSync("manual")).error, null);
  const opening = await verify(pg, db, 10000);
  const targets = await db.all(`select id from movements where id<=1500 and movement_type='expense'
    and status='posted' order by id limit 600`);
  assert.equal(targets.length, 600);
  const version = await db.get("pragma user_version");
  const results = { scan: { edit: [], void: [], delete: [] }, indexed: { edit: [], void: [], delete: [] } };
  // ABBA with the same hydrated mirror, real runtime, equivalent posted expenses and growing queue.
  for (const [block, mode] of ["scan", "indexed", "indexed", "scan"].entries()) {
    if (mode === "scan") {
      for (const table of tables) await db.exec(`drop index if exists ${table}_movement_idx`);
    } else {
      await migrate(db);
    }
    assert.deepEqual(await db.get("pragma user_version"), version);
    for (const table of tables) {
      const plan = await db.all(`explain query plan select data from ${table}
        where json_extract(data, '$.movement_id') = ?`, [1503]);
      assert.equal(plan.some(row => row.detail.includes(table + "_movement_idx")), mode === "indexed");
    }
    await assert.rejects(runtime.deleteMovement(1, 1503), /Necesitas internet/);
    await assert.rejects(runtime.updateMovement(1, 1504, { sourceAmount: 1.25 }), /Necesitas internet/);
    for (let i = 0; i < 50; i++) {
      const n = block*150 + i*3;
      const actions = {
        edit: () => runtime.updateMovement(1, targets[n].id, { sourceAmount: 1.24 }),
        void: () => runtime.voidMovement(1, targets[n+1].id),
        delete: () => runtime.deleteMovement(1, targets[n+2].id),
      };
      for (const [name, action] of Object.entries(actions)) {
        const start = performance.now();
        const saved = await action();
        results[mode][name].push(performance.now()-start);
        assert.equal(saved, true);
      }
    }
    assert.equal(runtime.getState().pending, (block+1)*150);
  }
  await migrate(db);
  const report = await runtime.requestSync("manual");
  assert.equal(report.error, null);
  assert.equal(report.applied, 600);
  assert.equal(report.rejected + report.retried + report.review, 0);
  assert.equal(await verify(pg, db, 9800), opening + 200 * (123 + 123 - 1));
  for (const table of tables) {
    const amount = table === "subscription_occurrences" ? "expected_amount" : "amount";
    const actual = await db.all(`select id,json_extract(data,'$.movement_id') as movement,
      round(cast(json_extract(data,'$.${amount}') as real)*10000) as value from ${table} order by id`);
    const ref = await pg.admin.query(`select id,movement_id as movement,
      (${amount}*10000)::integer as value from ${table} order by id`);
    assert.equal(actual.length, 10000);
    assert.deepEqual(actual.map(row => ({ ...row })), ref.rows);
  }
  for (const [mode, flows] of Object.entries(results)) {
    t.diagnostic(JSON.stringify({ mode, edit: stats(flows.edit), void: stats(flows.void), delete: stats(flows.delete) }));
  }
});
