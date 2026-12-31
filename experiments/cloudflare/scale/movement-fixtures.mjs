import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import "tsx/cjs";

const require = createRequire(import.meta.url);
const { computeAccountBalances } = require("../../../lib/offline/movement-store.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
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

export { migration, seed, stamp, verify };
