import assert from "node:assert/strict";
import { seed, stamp } from "./movement-fixtures.mjs";
import { decimal, utc } from "../values.mjs";

export async function seedBoth(pg,d,size,history) {
  await seed(pg,size);
  await pg.admin.exec(`INSERT INTO subscriptions(workspace_id) SELECT 1 FROM generate_series(1,100);
    INSERT INTO subscriptions(workspace_id) VALUES(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1+(i-1)%100,date '2024-01-01'+i,19.29 FROM generate_series(1,${history}) i;
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(101,'2024-01-01',999.99);`);
  await seedWorker(d,size,history);
}

export async function seedWorker(d,size,history) {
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
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<101)
    INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
      SELECT CASE WHEN i=101 THEN 2 ELSE 1 END,'fixture-'||i,'19.29','monthly','2024-01-01' FROM seq`).run();
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<?)
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1+(i-1)%100,date('2024-01-01','+'||i||' days'),'19.29' FROM seq`).bind(history).run();
  await d.db.prepare(`INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
    VALUES(101,'2024-01-01','999.99')`).run();
}

function movement(row) {
  const money = v => v == null ? null : decimal(v,2);
  return [row.id,row.workspace_id,row.movement_type,row.status,utc(row.occurred_at),
    row.source_account_id,row.destination_account_id,money(row.source_amount),money(row.destination_amount),
    row.description,row.client_dedupe_key];
}

// Compare bounded pages from both servers and both local stores. Keep unpopulated
// fields and server-managed timestamps out of the cross-engine comparison.
export async function compareLedgers(pg,d,clients,movementCount,paymentCount) {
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
  assert.equal(n,movementCount);
  const query = "SELECT id,subscription_id,expected_amount,CAST(due_date AS text) AS due_date FROM subscription_occurrences WHERE subscription_id<=100 ORDER BY id";
  const payment = r => [r.id,r.subscription_id,decimal(r.expected_amount,2),r.due_date];
  const payments = (await pg.admin.query(query)).rows.map(payment);
  assert.equal(payments.length,paymentCount);
  assert.deepEqual((await d.db.prepare(query).all()).results.map(payment),payments);
  for (const {db} of clients) {
    const rows = await db.all("SELECT data FROM subscription_occurrences ORDER BY id");
    assert.deepEqual(rows.map(row=>payment(JSON.parse(row.data))),payments);
  }
}
