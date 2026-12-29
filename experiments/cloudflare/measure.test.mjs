import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { direct } from "./columns.mjs";
import { server } from "./server.mjs";

test("D1 counters, wire size and four concurrent readers", async t => {
  const d = await server();
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1,uid);
  const tx = d.transportFor(uid);
  const at = "2024-02-29T12:34:56.000000Z";
  await d.db.prepare(`WITH RECURSIVE series(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM series WHERE i<2001)
    INSERT INTO movements(workspace_id,movement_type,occurred_at,updated_at,source_amount)
    SELECT 1,'expense',?,?,'1.25' FROM series`).bind(at,at).run();
  let cursors = {};
  const pull = () => tx.pullChanges(1,cursors,direct,1000);
  function record(label) {
    const data = d.metrics.splice(0);
    assert.ok(data.every(r => r.status === 200 && Number.isFinite(r.read) && Number.isFinite(r.written)));
    const totals = Object.fromEntries(["queries","read","written","sent","received"].map(k => [k, data.reduce((n,r) => n+r[k],0)]));
    t.diagnostic(JSON.stringify({ label, calls: data.length, ...totals }));
    return totals;
  }
  for (let n = 0; n < 3; n++) {
    const { tables } = await pull();
    cursors = Object.fromEntries(direct.map(k => [k,tables[k].next]));
    assert.equal(tables.movements.rows.length,n === 2 ? 1 : 1000);
  }
  const initial = record("initial");
  assert.equal((await pull()).tables.movements.rows.length,0);
  const idle = record("idle");
  assert.equal(idle.written,0);
  assert.ok(idle.read < initial.read);
  await tx.pullSubscriptionOccurrences(1,{},1000);
  record("child-empty");
  await tx.liveIds(1,direct);
  const ids = record("live");
  assert.ok(ids.read >= 2001);
  const [row_id] = await tx.reserveIds(1,"movements",200);
  record("reserve");
  const op = { table: "movements", kind: "insert", op_id: randomUUID(), workspace_id: 1,
    row_id, fields: { movement_type: "expense", occurred_at: at, source_amount: "1.25" }, base_updated_at: null };
  assert.equal((await tx.pushBatch([op]))[0].status,"applied");
  assert.ok(record("insert").written > 0);
  assert.equal((await tx.pushBatch([op]))[0].replayed,true);
  assert.equal(record("replay").written,0);
  const { tables } = await pull();
  assert.equal(tables.movements.rows.length,1);
  record("delta");
  cursors.movements = tables.movements.next;
  const start = performance.now();
  for (let round = 0; round < 5; round++) {
    const reads = await Promise.all(Array.from({ length: 4 },pull));
    assert.ok(reads.every(r => r.tables.movements.rows.length === 0));
  }
  const durations = d.metrics.map(x => x.ms).sort((a,b) => a-b);
  t.diagnostic(JSON.stringify({ concurrent: 4, p50: durations[9], p95: durations[18], elapsedMs: performance.now() - start }));
  record("concurrent");
});
