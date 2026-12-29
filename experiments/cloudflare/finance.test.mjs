import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import "tsx/cjs";
import { selectPeriodTotals } from "@darkmoney/shared/aggregations";
import { buildFutureFlowWindows } from "@darkmoney/shared/future-flow";
import { createTestServer } from "../../lib/offline/__tests__/helpers/pglite-server.ts";
import { server } from "./server.mjs";
import { utc } from "./values.mjs";
import { direct } from "./columns.mjs";
const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../lib/offline/sync-engine.ts");
const { computeAccountBalances } = require("../../lib/offline/movement-store.ts");
const { collapseSubscriptionPaymentRows } = require("../../services/queries/subscription-payment-rows.ts");

const at = "2024-02-29T23:59:59.123456-05:00";
const next = "2024-03-04";
function fixture() {
  const expense = (id, value, overrides = {}) => ({ id, movement_type: "expense", source_account_id: 1,
    source_amount: value, ...overrides });
  const income = (id, value, overrides = {}) => ({ id, movement_type: "income", destination_account_id: 1,
    destination_amount: value, ...overrides });
  const part = split_index => ({ split_index, split_total: 2, split_group: "synthetic" });
  return [
    income(1,1000), expense(2,20.25),
    expense(3,40,{ movement_type: "transfer", destination_account_id: 2, destination_amount: 10, fx_rate: "0.25000000" }),
    income(4,1.25,{ movement_type: "adjustment" }), income(5,5,{ movement_type: "refund" }),
    expense(6,2.5,{ movement_type: "subscription_payment", subscription_id: 1, metadata: part(1) }),
    expense(7,1.5,{ movement_type: "subscription_payment", metadata: part(2) }),
    expense(8,10,{ source_account_id: 3 }), income(9,2.5,{ destination_account_id: 2 }),
    expense(10,15,{ movement_type: "obligation_payment", obligation_id: 1 }),
    income(11,20,{ movement_type: "obligation_payment", obligation_id: 2 }),
    expense(12,8,{ movement_type: "subscription_payment", subscription_id: 1 }),
    expense(13,23), income(14,50), expense(15,2,{ occurred_at: "2024-03-01T05:00:00.000000Z" }),
  ];
}
const insert = (table, row_id, fields, workspace_id = 1) => ({ op_id: randomUUID(), workspace_id, row_id, table,
  fields, kind: "insert", base_updated_at: null });
function group(...ops) {
  const group_id = randomUUID();
  return ops.map(op => ({ ...op, group_id, group_size: ops.length }));
}

test("independent ledger, period, budget and scheduled flow reconciliation", async t => {
  const pg = await createTestServer();
  t.after(() => pg.close());
  const d = await server();
  t.after(d.close);
  const uid = randomUUID();
  for (const ws of [1,2]) {
    await pg.addMember(ws,uid);
    await d.addMember(ws,uid);
  }
  const tx = d.transportFor(uid);
  const ref = pg.transportFor(uid);
  // Extend only the synthetic PGlite catalogs with fields consumed by these reports.
  await pg.admin.exec(`
    ALTER TABLE counterparties ADD COLUMN type text;
    ALTER TABLE subscriptions ADD COLUMN amount numeric(14,2), ADD COLUMN status text, ADD COLUMN start_date date,
      ADD COLUMN frequency text, ADD COLUMN currency_code text, ADD COLUMN next_due_date date;
    ALTER TABLE recurring_income ADD COLUMN amount numeric(14,2), ADD COLUMN status text, ADD COLUMN start_date date,
      ADD COLUMN frequency text, ADD COLUMN currency_code text, ADD COLUMN next_expected_date date;
    ALTER TABLE budgets ADD COLUMN limit_amount numeric(14,2), ADD COLUMN alert_percent numeric(5,2),
      ADD COLUMN recurrence text, ADD COLUMN period_start date, ADD COLUMN period_end date, ADD COLUMN currency_code text;`);
  const schedule = { name: "fixture", status: "active", frequency: "monthly", start_date: "2024-02-01", currency_code: "PEN" };
  const ops = [
    ...[["PEN",100],["USD",30],["PEN",-20]].map(([currency_code, opening_balance], i) =>
      insert("accounts", i + 1, { name: "fixture", type: i === 2 ? "credit_card" : "cash", currency_code, opening_balance })),
    insert("counterparties",1,{ name: "fixture", type: "person" }),
    insert("subscriptions",1,{ ...schedule, amount: 8, next_due_date: next }),
    insert("recurring_income",1,{ ...schedule, amount: 50, next_expected_date: "2024-02-29" }),
    insert("budgets",1,{ name: "fixture", limit_amount: 40, alert_percent: 75, currency_code: "PEN", recurrence: "monthly",
      period_start: "2024-02-01", period_end: "2024-02-29" }),
    ...["payable","receivable"].map((direction,i) => insert("obligations", i+1, {
      title: "fixture", counterparty_id: 1, principal_amount: 100, installment_amount: 25, installment_count: 4,
      currency_code: "PEN", direction, due_date: next, start_date: "2024-02-01" })),
  ];
  for (const { id, ...f } of fixture()) {
    const movement = insert("movements", id, { occurred_at: at, description: "fixture", ...f });
    if (f.obligation_id) ops.push(...group(movement,insert("obligation_events", f.obligation_id,{
      obligation_id: f.obligation_id, event_type: "payment", event_date: "2024-02-29", movement_id: id,
      amount: f.source_amount ?? f.destination_amount, installment_no: 1 })));
    else if (id === 14) ops.push(...group(movement,
      insert("recurring_income_occurrences",1,{ recurring_income_id: 1, expected_date: "2024-02-29", actual_date: "2024-02-29",
        movement_id: id, amount: "50.0000", currency_code: "PEN", status: "on_time" }),
      { ...insert("recurring_income",1,{ next_expected_date: next }), kind: "update" }));
    else ops.push(movement);
  }
  ops.push({ ...insert("movements",13,{ status: "voided" }), kind: "update" });
  const other = [insert("accounts",4,{ name: "fixture", currency_code: "USD", opening_balance: 0 },2),
    insert("movements",16,{ movement_type: "income", occurred_at: at, destination_account_id: 4, destination_amount: 8 },2)];
  for (const batch of [ops, other]) {
    for (const api of [ref,tx]) {
      const result = await api.pushBatch(batch);
      assert.deepEqual(result.map(r => r.code ?? r.status),batch.map(() => "applied"));
      assert.ok((await api.pushBatch(batch)).every(r => r.replayed));
    }
  }
  const rates = new Map([["USD:PEN",4]]);
  const read = async (api, ws) => (await api.pullChanges(ws,{},direct,100)).tables;
  const devices = [tx,ref].map(transport => {
    const db = createTestDriver();
    return { db, engine: new SyncEngine({ db,transport }) };
  });
  for (const ws of [1,2]) {
    const actual = await read(tx,ws);
    const expected = await read(ref,ws);
    const ledger = table => table.movements.rows.map(r => [r.id, r.workspace_id, r.status, utc(r.occurred_at), r.movement_type,
      r.source_account_id, r.destination_account_id, Number(r.source_amount), Number(r.destination_amount),
      Number(r.fx_rate), r.metadata, r.obligation_id, r.subscription_id]).sort((a,b) => a[0]-b[0]);
    assert.deepEqual(ledger(actual), ledger(expected));
    assert.equal(actual.movements.rows.length, ws === 1 ? 15 : 1);
    const accountCurrencyMap = new Map(actual.accounts.rows.map(a => [a.id, a.currency_code]));
    const sqlBalances = (await pg.admin.query(`SELECT a.id::int id,a.currency_code,a.opening_balance,
        COALESCE(sum(m.destination_amount) FILTER (WHERE m.destination_account_id=a.id),0) incoming,
        COALESCE(sum(m.source_amount) FILTER (WHERE m.source_account_id=a.id),0) outgoing
      FROM accounts a LEFT JOIN movements m ON m.workspace_id=a.workspace_id AND m.status='posted'
      WHERE a.workspace_id=$1 GROUP BY a.id ORDER BY a.id`,[ws])).rows;
    for (const { db, engine } of devices) {
      assert.equal((await engine.syncNow(ws)).error,null);
      const balances = await computeAccountBalances(db,ws);
      assert.equal(balances.length,sqlBalances.length);
      for (const row of sqlBalances) {
        const account = actual.accounts.rows.find(a => a.id === row.id);
        assert.equal(account.currency_code,row.currency_code);
        assert.equal(account.opening_balance,row.opening_balance);
        assert.deepEqual(balances.find(a => a.accountId === row.id), {
          accountId: row.id, totalIn: Number(row.incoming), totalOut: Number(row.outgoing),
          currentBalance: Number(row.opening_balance) + Number(row.incoming) - Number(row.outgoing),
        });
      }
    }
    const shared = actual.movements.rows.map(r => ({ id: r.id, status: r.status, movementType: r.movement_type,
      sourceAmount: Number(r.source_amount), destinationAmount: Number(r.destination_amount),
      sourceAccountId: r.source_account_id, destinationAccountId: r.destination_account_id, occurredAt: r.occurred_at }));
    for (const displayCurrency of ["PEN","USD"]) for (const month of [2,3]) {
      const start = new Date(Date.UTC(2024,month-1,1,5));
      const end = new Date(Date.UTC(2024,month,1,5)-1);
      const report = selectPeriodTotals(shared,start,end,{ displayCurrency, baseCurrency: "PEN", accountCurrencyMap, exchangeRateMap: rates });
      const [row] = (await pg.admin.query(`SELECT
        sum(coalesce(destination_amount,0) * CASE WHEN a.currency_code='USD' THEN 4 ELSE 1 END) incoming,
        sum(coalesce(source_amount,0) * CASE WHEN a.currency_code='USD' THEN 4 ELSE 1 END) outgoing
        FROM movements m JOIN accounts a ON a.id=coalesce(m.source_account_id,m.destination_account_id)
        WHERE m.workspace_id=$1 AND m.status='posted' AND m.movement_type<>'transfer'
        AND extract(month FROM m.occurred_at AT TIME ZONE 'America/Lima')=$2`,[ws,month])).rows;
      const factor = displayCurrency === "USD" ? 4 : 1;
      const income = Number(row.incoming)/factor, expense = Number(row.outgoing)/factor;
      assert.deepEqual(report,{ income,expense,net: income - expense });
    }
    if (ws !== 1) continue;
    const receipts = collapseSubscriptionPaymentRows(actual.movements.rows.filter(r => r.movement_type === "subscription_payment"),1);
    assert.deepEqual(receipts.map(r => Number(r.source_amount)).sort(),[4,8]);
    const budget = actual.budgets.rows[0];
    const spend = actual.movements.rows.filter(r => r.status === "posted" && ["subscription_payment","expense"].includes(r.movement_type)
      && new Date(r.occurred_at) < new Date("2024-03-01T05:00:00Z")).reduce((n,r) => n + Number(r.source_amount),0);
    const [alert] = (await pg.admin.query(`SELECT sum(source_amount) spend, sum(source_amount)*100 >= b.limit_amount*b.alert_percent hit
      FROM movements m JOIN budgets b ON b.workspace_id=m.workspace_id WHERE m.status='posted'
      AND m.movement_type IN ('expense','subscription_payment') AND (m.occurred_at AT TIME ZONE 'America/Lima')::date
      BETWEEN b.period_start AND b.period_end GROUP BY b.id`)).rows;
    assert.equal(spend,Number(alert.spend));
    assert.equal(spend*100 >= Number(budget.limit_amount)*Number(budget.alert_percent),alert.hit);
    assert.equal(alert.hit,true);
    const obligations = [];
    for (const o of actual.obligations.rows) {
      const events = (await d.db.prepare("SELECT amount FROM obligation_events WHERE obligation_id=?").bind(o.id).all()).results;
      const pendingAmount = Number(o.principal_amount) - events.reduce((n,e) => n+Number(e.amount),0);
      const [p] = (await pg.admin.query(`SELECT principal_amount-sum(e.amount) AS pending,installment_amount,installment_count
        FROM obligations o JOIN obligation_events e ON e.obligation_id=o.id WHERE o.id=$1 GROUP BY o.id`,[o.id])).rows;
      assert.deepEqual([pendingAmount,o.installment_amount,o.installment_count], [Number(p.pending),p.installment_amount,p.installment_count]);
      obligations.push({ pendingAmount, direction: o.direction, status: o.status, installmentAmount: Number(o.installment_amount),
        dueDate: o.due_date, currencyCode: o.currency_code });
    }
    const [sub] = actual.subscriptions.rows, [arrival] = actual.recurring_income.rows;
    assert.equal(actual.recurring_income_occurrences.rows[0].amount,expected.recurring_income_occurrences.rows[0].amount);
    assert.equal(arrival.next_expected_date,expected.recurring_income.rows[0].next_expected_date);
    const windows = buildFutureFlowWindows(obligations,
      [{ nextDueDate: sub.next_due_date, status: sub.status, amount: Number(sub.amount), currencyCode: sub.currency_code }],
      [{ nextExpectedDate: arrival.next_expected_date, status: arrival.status, amount: Number(arrival.amount), currencyCode: arrival.currency_code }],
      "PEN",rates,0,"PEN",new Date(2024,2,1));
    for (const w of windows) assert.deepEqual([w.expectedInflow,w.expectedOutflow,w.estimatedBalance,w.scheduledCount,w.unconvertedCount],[75,33,42,4,0]);
  }
});
