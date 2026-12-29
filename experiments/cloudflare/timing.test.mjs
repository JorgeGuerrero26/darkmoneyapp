import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import test from "node:test";
import "tsx/cjs";
import { server } from "./server.mjs";
const require = createRequire(import.meta.url);
const { SyncEngine } = require("../../lib/offline/sync-engine.ts");
const { createTestDriver } = require("../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal } = require("../../lib/offline/movement-writes.ts");
const { computeAccountBalances } = require("../../lib/offline/movement-store.ts");
const { countOutbox } = require("../../lib/offline/outbox.ts");

test("isolated queue, retry and projection timings across a lost response", async t => {
  const d = await server();
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1, uid);
  await d.db.prepare("INSERT INTO accounts(workspace_id,name) VALUES(1,'fixture')").run();
  const db = createTestDriver();
  const stats = {};
  async function time(key, run) {
    const start = performance.now();
    try { return await run(); }
    finally { stats[key] = performance.now() - start; }
  }
  const tx = await time("localSessionMs", () => d.transportFor(uid));
  let now = Date.now(), calls = 0;
  const engine = new SyncEngine({ db, now: () => now, transport: { ...tx, async pushBatch(ops) {
    const result = await tx.pushBatch(ops);
    if (++calls === 1) throw Error("Network request failed");
    assert.equal(result[0].replayed, true);
    return result;
  } } });
  assert.equal((await engine.syncNow(1)).hydrated,true);
  d.metrics.length = 0;
  const occurred_at = "2024-02-29T12:00:00.000Z";
  const created = await time("enqueueMs", () => createMovementLocal(db,{ userId: uid, workspaceId: 1, nowIso: occurred_at,
    fields: { movement_type: "expense", occurred_at, status: "posted", source_account_id: 1, source_amount: 1 } }));
  assert.ok(created);
  const [before] = await time("pendingViewMs", () => computeAccountBalances(db,1));
  const lost = await time("unconfirmedMs", () => engine.syncNow(1));
  assert.equal(lost.retried,1);
  assert.equal(await countOutbox(db),1);
  now += 600000;
  const retry = await time("retryMs", () => engine.syncNow(1));
  assert.equal(retry.error,null);
  assert.equal(await countOutbox(db),0);
  const [after] = await time("confirmedViewMs", () => computeAccountBalances(db,1));
  assert.equal(before.currentBalance,-1);
  assert.deepEqual(after,before);
  assert.equal(calls,2);
  t.diagnostic(JSON.stringify({ ...stats, retries: lost.retried, requests: d.metrics.length,
    sql: d.metrics.reduce((sum,m) => sum+m.queries,0), requestMs: d.metrics.reduce((sum,m) => sum+m.ms,0) }));
});
