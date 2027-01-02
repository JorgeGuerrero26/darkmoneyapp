import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import "tsx/cjs";
import { createTestServer } from "../../lib/offline/__tests__/helpers/pglite-server.ts";
import { server } from "./server.mjs";
import { read } from "./read.mjs";
import { child, direct, columns } from "./columns.mjs";
import { date, decimal, utc } from "./values.mjs";
import { migrate } from "./schema.mjs";

const require = createRequire(import.meta.url);
const { SyncEngine } = require("../../lib/offline/sync-engine.ts");
const { createTestDriver } = require("../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { DIRECT_MIRRORED_TABLES } = require("../../lib/offline/schema.ts");
const past = "2024-02-29T23:59:59.123456Z";

test("schema, exact decimals, instants and full scoped download vs local PostgreSQL", async t => {
  const d = await server();
  t.after(d.close);
  await migrate(d.db);
  const pg = await createTestServer();
  t.after(() => pg.close());
  const uid = randomUUID();
  await d.addMember(1, uid);
  await pg.addMember(1, uid);
  const tx = d.transportFor(uid);
  const ref = pg.transportFor(uid);
  assert.deepEqual([...direct].sort(), [...DIRECT_MIRRORED_TABLES].sort());
  for (const n of ["0", "-0.005", "-1.234999", "999999999999.99", "90000000000000.1234", "0.000000015"]) {
    for (const scale of [2, 4, 8]) {
      const sql = "SELECT round($1::numeric,$2::int)::text AS n";
      assert.equal(decimal(n, scale, 26), (await pg.admin.query(sql, [n, scale])).rows[0].n);
    }
  }
  assert.throws(() => decimal("1000000000000", 2, 14));
  assert.throws(() => date("2025-02-29"));
  assert.equal(utc("2024-02-29T23:59:59.123456-05:00"), "2024-03-01T04:59:59.123456Z");
  const cut = "2024-03-01T04:59:59.999999Z";
  assert.equal((await pg.admin.query("SELECT ($1::timestamptz at time zone 'America/Lima')::date::text d", [cut])).rows[0].d, "2024-02-29");
  const query = `INSERT INTO movements(workspace_id,movement_type,occurred_at,updated_at,source_amount)
    SELECT CASE WHEN i=2002 THEN 2 ELSE 1 END,'expense','${past}','${past}',`;
  await pg.admin.exec(query + "i/100.0 FROM generate_series(1,2002) i");
  await d.db.prepare("WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<2002) " +
    query + "printf('%.2f',i/100.0) FROM seq").run();
  const projection = row => [row.id, row.workspace_id, utc(row.updated_at), utc(row.occurred_at),
    row.movement_type, row.status, decimal(row.source_amount,2), row.destination_amount, row.metadata];
  let cursors = {};
  for (const count of [1000, 1000, 1, 0]) {
    const page = (await tx.pullChanges(1, cursors, direct, 1000)).tables;
    const expected = (await ref.pullChanges(1, cursors, direct, 1000)).tables;
    for (const table of direct) {
      assert.equal(page[table].has_more, expected[table].has_more);
      assert.deepEqual(page[table].rows.map(projection), expected[table].rows.map(projection));
      assert.equal(page[table].rows.length, table === "movements" ? count : 0);
    }
    cursors = Object.fromEntries(direct.map(k => [k, page[k].next]));
  }
  assert.deepEqual(await tx.liveIds(1, direct), await ref.liveIds(1, direct));
  const stamp = utc(new Date(Date.now() - 30000).toISOString());
  await d.db.prepare("UPDATE movements SET updated_at=? WHERE id=1").bind(stamp).run();
  assert.deepEqual((await tx.pullChanges(1, cursors, ["movements"], 10)).tables.movements.rows.map(r => r.id), [1]);
  await assert.rejects(tx.pullChanges(1, {}, ["accounts;--"], 10), /400/);
  await assert.rejects(tx.pullChanges(1, {}, direct, 1001), /400/);
  await assert.rejects(tx.pullChanges(1, { movements: { since: "bad" } }, direct, 10), /400/);
  await assert.rejects(tx.liveIds(2, direct), /403/);
  await assert.rejects(tx.pullChanges(2, {}, direct, 10), /403/);
  await assert.rejects(tx.pullSubscriptionOccurrences(2, {}, 10), /403/);

  let calls = 0;
  const db = createTestDriver();
  const engine = new SyncEngine({ db, transport: { ...tx, async pullChanges(...args) {
    if (++calls === 2) throw Error("offline");
    return tx.pullChanges(...args);
  } } });
  const first = await engine.syncNow(1);
  assert.ok(first.error);
  assert.equal(await engine.isHydrated(1), false);
  assert.equal(await engine.isTableHydrated(1, "movements"), false);
  assert.equal((await db.get("SELECT after_id FROM sync_cursors WHERE table_name='movements'")).after_id, 1001);
  const retry = await engine.syncNow(1);
  assert.equal(retry.hydrated, true);
  assert.equal((await db.get("SELECT count(*) AS n FROM movements")).n, 2001);
});

async function seedCatalog(d,uid) {
  const values = { workspace_id: 1, user_id: uid, counterparty_id: 1, subscription_id: 1, recurring_income_id: 1,
    status: "active", amount: "90000000000000.1234", currency_code: "PEN", expected_amount: "1.25",
    subscriptions: "1.25", movement_type: "expense", occurred_at: past };
  for (const table of ["counterparties","subscriptions","recurring_income",...direct.filter(t =>
    !["counterparties","subscriptions","recurring_income"].includes(t)),child]) {
    const data = {};
    for (const [name, type] of Object.entries(columns[table])) {
      if (type.endsWith("?") || ["id","created_at","updated_at"].includes(name)) continue;
      data[name] = values[name] ?? (type === "date" ? "2024-02-29" : type === "jsonb" ? "{}"
        : type === "bool" || type.startsWith("int") ? 1 : type.startsWith("numeric") ? "1.00" : "fixture");
    }
    if (table === "subscriptions" || table === "recurring_income") data.amount = values.subscriptions;
    await d.db.prepare(`INSERT INTO ${table}(${Object.keys(data)}) VALUES(${Object.keys(data).map(() => "?")})`)
      .bind(...Object.values(data)).run();
  }
  return values;
}

test("strict catalog, all non-empty tables, nullable fields, child scope and cascade", async t => {
  const d = await server();
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1, uid);
  const tx = d.transportFor(uid);
  const values = await seedCatalog(d,uid);
  const { tables } = await tx.pullChanges(1, {}, direct, 1000);
  for (const k of direct) {
    assert.equal(tables[k].rows.length, 1);
    assert.deepEqual(Object.keys(tables[k].rows[0]).sort(), Object.keys(columns[k]).sort());
  }
  assert.equal(tables.recurring_income_occurrences.rows[0].amount, values.amount);
  assert.equal(tables.movements.rows[0].source_amount, null);
  const peer = randomUUID();
  await d.addMember(1, peer);
  const other = d.transportFor(peer);
  const goals = ["workspace_financial_goals"];
  assert.deepEqual(await other.liveIds(1, goals), { workspace_financial_goals: [] });
  assert.deepEqual((await other.pullChanges(1, {}, goals, 10)).tables.workspace_financial_goals.rows, []);
  assert.deepEqual((await tx.pullSubscriptionOccurrences(1, {}, 1)).live_ids, [1]);
  await d.db.prepare("DELETE FROM subscriptions WHERE id=1").run();
  assert.deepEqual((await tx.pullSubscriptionOccurrences(1, {}, 1)).live_ids, []);
  await assert.rejects(d.db.prepare("INSERT INTO accounts(workspace_id,name,id) VALUES(1,'x',9007199254740992)").run());
});

test("joined history is opt-in, paginated and scoped inside the same D1 batch", async t => {
  const d = await server();
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1,uid,"viewer");
  const client = d.transportFor(uid,{ includeHistory:true });
  await d.db.exec([
    "INSERT INTO accounts(workspace_id,name) VALUES(1,'first'),(1,'second'),(2,'private')",
    "INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date) VALUES(1,'a','1.00','monthly','2024-01-01'),(2,'b','2.00','monthly','2024-01-01')",
    "INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(1,'2024-01-01','1.00'),(1,'2024-02-01','2.00'),(2,'2024-01-01','999.99')",
  ].join(";\n"));
  const tables = ["accounts"];
  const cursors = { [child]: { since:past, after_id:0 } };
  assert.equal((await d.transportFor(uid).pullChanges(1,cursors,tables,2)).subscription_history,undefined);
  assert.equal((await client.pullChanges(1,{},tables,2)).subscription_history,undefined);
  const more = await client.pullChanges(1,cursors,tables,1);
  assert.ok(more.tables.accounts.has_more);
  assert.equal(more.subscription_history,undefined);
  const last = await client.pullChanges(1,{ ...cursors, accounts:more.tables.accounts.next },tables,1);
  assert.equal(d.metrics.at(-1).dbCalls,1);
  assert.equal(d.metrics.at(-1).queries,3);
  assert.deepEqual(last.tables.accounts.rows.map(r=>r.name),["second"]);
  assert.deepEqual(last.subscription_history.live_ids,[1,2]);
  assert.equal(last.subscription_history.has_more,true);
  assert.deepEqual(last.subscription_history.rows.map(r=>r.expected_amount),["1.00"]);
  const next = await client.pullSubscriptionOccurrences(1,last.subscription_history.next,1);
  assert.deepEqual(next.rows.map(r=>r.expected_amount),["2.00"]);
  await assert.rejects(client.pullChanges(2,cursors,tables,2), /403/);
  await assert.rejects(client.pullChanges(1,{[child]:{since:past,after_id:-1}},tables,2), /400/);
  let revoked = false;
  const ctx = { ws:1,uid,sql:(query,...args)=>d.db.prepare(query).bind(...args),db:{
    async batch(statements) {
      await d.db.prepare("DELETE FROM workspace_members WHERE workspace_id=1").run();
      const results = await d.db.batch(statements);
      assert.ok(results.every(r => r.results.length === 0));
      revoked = true;
      return results;
    },
  }};
  await assert.rejects(read(ctx,"pull_changes",{cursors,tables,limit:10,include_history:true}), err=>err.status===403);
  assert.equal(revoked,true);
  await assert.rejects(client.liveIds(1,tables), /403/);
});

test("combined confirmation pages preserve all direct fields, ties and per-table limits in any order",async t=>{
  const d=await server({combinedPages:true,historyDeltas:true,singleRead:true});
  t.after(d.close);
  const uid=randomUUID();
  await d.addMember(1,uid);
  await seedCatalog(d,uid);
  const {send}=d.login(uid);
  const tx=d.transportFor(uid,{historyDeltas:true,historyVersions:true});
  const op={workspace_id:1,op_id:randomUUID(),table:"movements",kind:"insert",row_id:88,
    fields:{source_account_id:1,source_amount:"1.23",movement_type:"expense",occurred_at:past,
      metadata:{labels:["á","a|b"],isTest:true},notes:"line one\nline two"}};
  const tied="2040-01-01T00:00:00.000123Z";
  await d.db.prepare(`INSERT INTO accounts(workspace_id,name,updated_at) VALUES
    (1,'first',?),(1,'second',?),(2,'other',?)`).bind(tied,tied,tied).run();
  const names=[...direct].reverse();
  async function compare(cursors,limit,token=null) {
    const response=await send("push_and_pull",{ops:[op],ws:1,include_history:true,history_deltas:true,
      history_token:token,cursors,tables:names,limit});
    assert.equal(response.status,200);
    const {changes}=await response.json();
    if(token) assert.equal(JSON.parse(response.headers.get('x-local-counts')).queries,5);
    const reference=await tx.pullChanges(1,cursors,names,limit,token);
    for(const name of names) {
      const left=changes.tables[name],right=reference.tables[name];
      assert.deepEqual(left.rows,right.rows,name);
      assert.equal(left.has_more,right.has_more,name);
      if(left.has_more || left.rows.length) assert.deepEqual(left.next,right.next,name);
    }
    return changes;
  }
  const full=await compare({},100);
  assert.deepEqual(full.tables.movements.rows.at(-1).metadata,op.fields.metadata);
  assert.ok(names.every(name=>full.tables[name].rows.length));
  const warm=await compare({subscription_occurrences:full.subscription_history.next},100,full.history_token);
  assert.equal(warm.history_unchanged,true);
  assert.deepEqual(warm.tables,full.tables);
  const first=await compare({},1);
  assert.ok(first.tables.accounts.has_more && first.tables.movements.has_more);
  assert.equal(first.subscription_history,undefined);
  const middle=await compare({accounts:first.tables.accounts.next,movements:first.tables.movements.next},1);
  assert.equal(middle.tables.accounts.rows[0].name,"first");
  assert.equal(middle.tables.movements.rows[0].id,88);
  const end=await compare({accounts:middle.tables.accounts.next,movements:middle.tables.movements.next},1);
  assert.equal(end.tables.accounts.rows[0].name,"second");
  assert.equal(end.tables.accounts.has_more,false);
  assert.deepEqual(end.tables.movements.rows,[]);
});
