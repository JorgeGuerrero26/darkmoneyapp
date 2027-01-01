import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { server } from "../server.mjs";
import { utc } from "../values.mjs";
import { httpTransport, pgListener } from "./http-control.mjs";

// Equal timestamps force every page to use the second part of the cursor.
// The future timestamp keeps the moving two-minute floor out of comparisons.
const at = "2040-02-29T12:00:00.123456Z";
const later = "2040-02-29T12:00:00.123457Z";
// Opt-in high-volume run. Hydrate in the same 1,000-row pages as SyncEngine,
// then time the same 50-row requests as the smaller control.
const large = process.env.DARKMONEY_LAB_LARGE_HISTORY === "1";
const count = large ? 10000 : 600;
const pageSize = large ? 1000 : 50;
const live = Array.from({ length: count }, (_, i) => i + 1);
const columns = "(subscription_id,due_date,expected_amount,status,paid_at,created_at,updated_at)";
const amount = "CASE WHEN i=1 THEN '999999999999.99' ELSE '0.01' END";
const payment = `'paid','${at}','${at}','${at}'`;

async function seed(pg, d) {
  await pg.admin.exec(`INSERT INTO subscriptions(workspace_id,name) VALUES(1,'a'),(1,'b'),(2,'z');
    INSERT INTO subscription_occurrences${columns}
    SELECT CASE WHEN i>${count} THEN 3 ELSE 1+i%2 END, DATE '2020-01-01'+i, (${amount})::numeric, ${payment}
    FROM generate_series(1,${count+1}) i ORDER BY i`);
  await d.db.prepare(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
    VALUES(1,'a','1.00','monthly','2020-01-01'),(1,'b','1.00','monthly','2020-01-01'),
          (2,'z','1.00','monthly','2020-01-01')`).run();
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<=${count})
    INSERT INTO subscription_occurrences${columns}
    SELECT CASE WHEN i>${count} THEN 3 ELSE 1+i%2 END, date('2020-01-01','+'||i||' days'), ${amount}, ${payment}
    FROM seq ORDER BY i`).run();
}

// Compare all stored fields. Only timestamp spelling and the server clock differ.
function comparable({ server_time, rows, next, ...rest }) {
  assert.ok(utc(server_time));
  return { ...rest, next: { ...next, since: utc(next.since) }, rows: rows.map(row => ({
    ...row, created_at: utc(row.created_at), updated_at: utc(row.updated_at),
    paid_at: row.paid_at && utc(row.paid_at),
  })) };
}

test("paired HTTP subscription history, tied cursors, payments, removals and permissions", async t => {
  const uid = randomUUID();
  const token = "Bearer " + randomUUID();
  const pg = await createTestServer();
  t.after(pg.close);
  const d = await server({ verify: h => h === token ? uid : null });
  t.after(d.close);
  await pg.addMember(1, uid);
  await d.addMember(1, uid, "viewer");
  await seed(pg, d);
  const pgOrigin = await pgListener(t, pg.transportFor(uid), token);
  const pgMetrics = [];
  const a = httpTransport(pgOrigin, token, pgMetrics);
  const b = httpTransport(d.origin, token, d.metrics);
  const bundled = httpTransport(d.origin,token,d.metrics,{includeHistory:true});
  async function checkJoined(cursor, reference, limit = 50) {
    const page = await bundled.pullChanges(1,{subscription_occurrences:cursor},["accounts"],limit);
    assert.equal(d.metrics.at(-1).dbCalls,1);
    assert.deepEqual(comparable(page.subscription_history),comparable(reference));
  }
  async function pair(cursor, reverse = false, limit = 50) {
    const pull = client => client.pullSubscriptionOccurrences(1, cursor, limit);
    const first = await pull(reverse ? b : a);
    const second = await pull(reverse ? a : b);
    assert.deepEqual(comparable(first), comparable(second));
    return reverse ? first : second;
  }
  let cursor = {};
  const ids = [];
  do {
    const page = await pair(cursor, false, pageSize);
    assert.deepEqual(page.live_ids, live);
    assert.ok(page.rows.every(r => r.workspace_id === 1 && r.status === "paid"));
    ids.push(...page.rows.map(r => r.id));
    assert.ok(ids.length <= count);
    assert.equal(page.rows.length, pageSize);
    assert.equal(page.has_more, ids.length < count);
    cursor = page.next;
  } while (ids.length < count);
  assert.deepEqual(ids, live);
  const idBytes = Buffer.byteLength(JSON.stringify(live));
  for (const [backend, metrics] of [["PG", pgMetrics], ["D1", d.metrics]]) {
    assert.equal(metrics.length, count / pageSize);
    t.diagnostic(JSON.stringify({ scenario: "hydrate", backend, count, pageSize,
      requests: metrics.length, idBytesPerPage: idBytes,
      received: metrics.reduce((sum, m) => sum + m.received, 0) }));
  }
  for (const [scenario, anchor] of [["page", {}], ["unchanged", cursor]]) {
    d.metrics.length = pgMetrics.length = 0;
    for (let i = 0; i < 100; i++) {
      const page = await pair(anchor, i % 2 === 1);
      assert.deepEqual(page.live_ids, live);
      assert.equal(page.rows.length, scenario === "page" ? 50 : 0);
      if (page.rows.length) assert.equal(page.rows[0].expected_amount, "999999999999.99");
    }
    for (const [backend, metrics] of [["PG", pgMetrics], ["D1", d.metrics]]) {
      assert.equal(metrics.length, 100);
      const times = metrics.map(m => m.elapsedMs).sort((x,y) => x-y);
      const totals = {};
      for (const key of backend === "D1" ? ["dbCalls","queries","read","written","received"] : ["received"]) {
        totals[key] = metrics.reduce((sum,m) => sum + m[key], 0);
      }
      if (backend === "D1") {
        assert.equal(totals.dbCalls, metrics.length);
        assert.equal(totals.queries, 2 * metrics.length);
        assert.ok(totals.read < 2 * count * metrics.length, "avoid scanning the history twice");
        assert.equal(totals.written, 0);
      }
      t.diagnostic(JSON.stringify({ scenario, backend, count, n: times.length, ...totals,
        median: ((times[49]+times[50])/2).toFixed(3), p95: times[94].toFixed(3) }));
    }
  }
  for (const change of [
    `UPDATE subscription_occurrences SET expected_amount='9.87',updated_at='${later}' WHERE id=2`,
    "DELETE FROM subscription_occurrences WHERE id=1",
  ]) {
    await pg.admin.exec(change);
    await d.db.prepare(change).run();
  }
  const edge = { since: at, after_id: count - 2 };
  const boundary = await pair(edge);
  await checkJoined(edge,boundary);
  await checkJoined({since:at,after_id:0},await pair({since:at,after_id:0}));
  assert.deepEqual(boundary.rows.map(r => r.id), [count - 1, count, 2]);
  const changed = await pair(cursor);
  await checkJoined(cursor,changed);
  assert.deepEqual(changed.rows.map(r => [r.id,r.expected_amount]), [[2,"9.87"]]);
  assert.deepEqual(changed.live_ids, live.slice(1));
  await assert.rejects(b.pullSubscriptionOccurrences(2, {}, 50), /403/);
  await assert.rejects(b.pullSubscriptionOccurrences(1, { after_id: -1 }, 50), /400/);
  await assert.rejects(b.pullSubscriptionOccurrences(1, cursor, 1001), /400/);
  // Test both subscriptions with no children and an entirely empty workspace.
  for (const change of ["DELETE FROM subscription_occurrences WHERE subscription_id IN (1,2)",
    "DELETE FROM subscriptions WHERE workspace_id=1"]) {
    await pg.admin.exec(change);
    await d.db.prepare(change).run();
    const empty = await pair(changed.next);
    await checkJoined(changed.next,empty);
    assert.deepEqual(empty.rows, []);
    assert.deepEqual(empty.live_ids, []);
    assert.equal(empty.has_more, false);
  }
  await d.db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(uid).run();
  await assert.rejects(b.pullSubscriptionOccurrences(1, cursor, 50), /403/);
});
