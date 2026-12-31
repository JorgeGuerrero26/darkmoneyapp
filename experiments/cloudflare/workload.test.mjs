import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createClient } from "@supabase/supabase-js";
import "tsx/cjs";

// No Expo or network. Exercise the actual query builder, reader and split reducer.
const require = createRequire(import.meta.url);
const instance = require.resolve("../../lib/offline/instance.ts");
require.cache[instance] = { loaded: true, exports: { offlineRuntime: { listRows: async () => null } } };
const history = require("../../services/queries/catalog-history.ts");
const columns = ["category_id", "subscription_id", "counterparty_id"];
const owners = new Map([[1, ["a"]], [2, ["a", "b"]]]);
const accounts = ["USD", "PEN"];
function seed(workspace_id, size) {
  return Array.from({ length: size }, (_, i) => ({
    id: workspace_id * 10000 + i, workspace_id, created_by_user_id: "a",
    metadata: i < 2 ? { split_group: "pair", split_index: i + 1, split_total: 2 } : {},
    category_id: i % 5 === 4 ? null : 1, subscription_id: i % 2 ? null : 1,
    counterparty_id: i % 4 === 3 ? null : 1, movement_type: "subscription_payment",
    status: i % 20 === 19 ? "voided" : "posted", occurred_at: "2024-02-29T04:59:59Z",
    source_amount: "1.25", destination_amount: null, source_account_id: i < 2 ? 1 : i % accounts.length + 1,
    destination_account_id: null,
  })).reverse();
}
const rows = [...seed(1, 10), ...seed(2, 2001)];

async function scenario(workspace, user, shared) {
  const metrics = { requests: 0, bytes: 0, queries: 0, retries: 0 };
  const measure = async (key, fn) => {
    const start = performance.now();
    try { return await fn(); }
    finally { metrics[key] = (metrics[key] ?? 0) + performance.now() - start; }
  };
  const session = await measure("sessionMs", async () => user);
  const client = createClient("https://fixture.invalid", "local", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async input => measure("requestsMs", () => {
      metrics.requests++;
      const q = new URL(input).searchParams;
      const selected = measure("queriesMs", () => {
        metrics.queries++;
        const ws = Number(q.get("workspace_id").slice(3));
        const group = q.get("metadata->>split_group");
        const start = Number(q.get("offset"));
        // This fixture has one timestamp. The tie-breaker alone must carry the whole page.
        const cursor = q.getAll("or").find(value => value.includes("id.lt."));
        const before = cursor ? Number(cursor.match(/id\.lt\.(\d+)/)[1]) : Infinity;
        const data = rows.filter(r => r.id < before && owners.get(ws)?.includes(session) && r.workspace_id === ws &&
          (!q.has("status") || q.get("status") === "eq." + r.status) &&
          (group ? group === "in.(pair)" && r.metadata.split_group === "pair" :
            columns.some(c => (q.has(c) || q.get("or")?.includes(c + ".")) && r[c] != null)));
        if (group) data.reverse();
        return data.slice(start, start + Number(q.get("limit")));
      });
      return selected.then(data => {
        const body = JSON.stringify(data);
        metrics.bytes += Buffer.byteLength(body);
        return new Response(body);
      });
    }) },
  });
  const read = await measure("queueMs", async () => shared ? history.createCatalogHistoryReader(client, workspace)
    : column => history.fetchCatalogMovementRows(client, workspace, column));
  const result = await Promise.all(columns.map(read));
  const view = await measure("viewMs", () => result.map(r => r.data.map(row => [row.id, row.source_amount])));
  return { view, metrics };
}

test("49842d84: same projections, fewer requests and bytes, including split lookup", async t => {
  for (const [ws, user] of [[1, "a"], [2, "b"], [1, "b"]]) {
    const before = await scenario(ws, user, false);
    const after = await scenario(ws, user, true);
    assert.deepEqual(after.view, before.view);
    if (ws === 1 && user === "b") assert.deepEqual(after.view, [[], [], []]);
    else {
      assert.ok(after.view.every(v => v.length));
      assert.ok(after.metrics.bytes < before.metrics.bytes);
      assert.ok(after.metrics.requests < before.metrics.requests);
      t.diagnostic(JSON.stringify([before.metrics, after.metrics]));
    }
  }
});
