import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createRequire } from "node:module";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { migration } from "./movement-fixtures.mjs";

async function setup(t) {
  const pg = await createTestServer();
  t.after(pg.close);
  const uid = randomUUID(), other = randomUUID();
  await pg.addMember(1,uid);
  await pg.addMember(2,other);
  await pg.admin.exec(`
    INSERT INTO subscriptions(workspace_id) VALUES(1),(1),(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount,updated_at)
      VALUES(1,'2025-01-01',12.34,'2025-01-01'),(1,'2025-02-01',0.01,'2025-01-01'),
            (3,'2025-03-01',999.99,'2025-01-01');
    UPDATE subscription_occurrences SET status='paid',paid_at='2025-01-01T13:00:00Z' WHERE id=1;
  `);
  await pg.admin.exec(await migration("20261231160000_pull_changes_delta.sql"));
  await pg.admin.exec(await migration("20261231164600_subscription_history_versions.sql"));
  await pg.admin.exec(await migration("20261231165400_subscription_history_cursor.sql"));
  const read = (user,ws,cursors,tables,limit,token) => pg.asUser(user,async () => (await pg.db.query(
    "select public.pull_changes_with_history($1,$2::jsonb,$3::text[],$4,$5) r",
    [ws,JSON.stringify(cursors),tables,limit,token ?? null])).rows[0].r);
  return {pg,uid,other,read};
}

test("history versions follow visible parents, changes and permissions in the same transaction",async t => {
  const { pg,uid,other,read } = await setup(t);
  const query = (token=null,user=uid,ws=1) => read(user,ws,{subscription_occurrences:{since:"2024-01-01"}},[],100,token);
  const first = await query();
  assert.match(first.history_token,/^[0-9a-f]{64}$/);
  assert.deepEqual(first.subscription_history.live_ids,[1,2]);
  const check = async token => {
    const result = await query(token);
    assert.equal(result.history_unchanged,true);
    assert.equal(result.history_token,token);
    assert.equal(result.subscription_history,undefined);
  };
  await check(first.history_token);
  await assert.rejects(query(first.history_token,other),{code:"42501"});
  const select = user => pg.asUser(user,async ()=>(await pg.db.query(
    "select subscription_id::int as id from sync_subscription_versions order by 1")).rows);
  assert.deepEqual(await select(uid),[{id:1}]);
  assert.deepEqual(await select(other),[{id:3}]);
  await assert.rejects(pg.asUser(uid,()=>pg.db.exec("delete from sync_subscription_versions")),{code:"42501"});
  const [access] = (await pg.admin.query(`select
    has_function_privilege('authenticated','private.invalidate_subscription_history()','execute') direct,
    has_function_privilege('anon','public.pull_changes_with_history(bigint,jsonb,text[],integer,text)','execute') anonymous`)).rows;
  assert.deepEqual(access,{direct:false,anonymous:false});
  await pg.admin.exec("BEGIN; DELETE FROM subscription_occurrences WHERE id=1; ROLLBACK");
  await check(first.history_token);
  await pg.admin.exec("UPDATE subscription_occurrences SET expected_amount=77.77 WHERE subscription_id=3");
  await check(first.history_token);
  await pg.addMember(1,other);
  assert.equal((await query(first.history_token,other)).history_unchanged,false);
  assert.equal((await query(first.history_token,other,2)).history_unchanged,false);
  assert.equal((await read(uid,1,{},[],100,first.history_token)).history_unchanged,false);
  const direct = await read(uid,1,{},["subscriptions"],1,null);
  assert.equal(direct.tables.subscriptions.has_more,true);
  assert.equal(direct.history_token,undefined);
  const partial = await read(uid,1,{},[],1,null);
  assert.equal(partial.subscription_history.has_more,true);
  assert.equal(partial.history_token,null);
  let marker = first.history_token;
  async function change(sql,ids) {
    await pg.admin.exec(sql);
    const fresh = await query(marker);
    assert.equal(fresh.history_unchanged,false);
    assert.notEqual(fresh.history_token,marker);
    assert.deepEqual(fresh.subscription_history.live_ids,ids);
    marker = fresh.history_token;
    await check(marker);
    return fresh;
  }
  await change("insert into subscription_occurrences(subscription_id,due_date,expected_amount) values(2,'2026-04-01',5),(2,'2026-04-02',6)",[1,2,4,5]);
  const updated = await change("update subscription_occurrences set expected_amount=9.99 where id=1",[1,2,4,5]);
  assert.equal(updated.subscription_history.rows.find(row=>row.id===1).expected_amount,"9.99");
  const otherBefore = await query(null,other,2);
  await change("update subscription_occurrences set subscription_id=3 where id=1",[2,4,5]);
  assert.deepEqual((await query(otherBefore.history_token,other,2)).subscription_history.live_ids,[1,3]);
  await change("delete from subscription_occurrences where id=4",[2,5]);
  await change("update subscriptions set workspace_id=2 where id=2",[2]);
  await change("delete from subscriptions where id=1",[]);
  await change("update subscriptions set workspace_id=1 where id=2",[5]);
  await change("truncate subscription_occurrences",[]);
  await pg.admin.query("delete from workspace_members where user_id=$1",[uid]);
  await assert.rejects(query(marker),{code:"42501"});
});

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");

test("SQLite rechecks expired versions, repairs moved payments and refuses stale answers",async t => {
  const { pg,uid,other,read } = await setup(t);
  const install = user => {
    const db = createTestDriver();
    t.after(()=>db.close());
    const remote = pg.transportFor(user);
    const sent = [], pages = [];
    const client = {db,now:Date.now(),sent,pages};
    client.engine = new SyncEngine({db,now:()=>client.now,transport:{
      ...remote,historyVersions:true,
      async pullChanges(ws,cursors,tables,limit,token) {
        sent.push(token);
        const result = await read(user,ws,cursors,tables,limit,token);
        if (client.afterResponse) await client.afterResponse(result);
        return result;
      },
      async pullSubscriptionOccurrences(ws,cursor,limit) {
        pages.push(cursor);
        return remote.pullSubscriptionOccurrences(ws,cursor,limit);
      },
    }});
    client.sync = async (ws,force=false) => {
      const r = await client.engine.syncNow(ws,{forceReconcile:force});
      assert.equal(r.error,null);
      return r;
    };
    client.rows = ws=>db.all("select id,money_cents from subscription_occurrences where workspace_id=? order by id",[ws]).then(rows=>rows.map(row=>({...row})));
    return client;
  };
  const a = install(uid), b = install(other);
  await a.sync(1);
  await b.sync(2);
  const original = [{id:1,money_cents:1234},{id:2,money_cents:1}];
  assert.deepEqual(await a.rows(1),original);
  await a.sync(1);
  const token = a.sent.at(-1);
  assert.match(token,/^[0-9a-f]{64}$/);
  assert.equal(a.pages.length,0);
  a.now += 299999;
  await a.sync(1);
  assert.equal(a.sent.at(-1),token);
  a.now += 1;
  await a.sync(1);
  assert.equal(a.sent.at(-1),undefined);
  a.now -= 1;
  await a.sync(1);
  assert.equal(a.sent.at(-1),undefined);
  await a.sync(1,true);
  assert.equal(a.sent.at(-1),undefined);
  a.afterResponse = result => { result.history_token="0".repeat(64); };
  assert.match((await a.engine.syncNow(1)).error,/versión/);
  assert.deepEqual(await a.rows(1),original);
  a.afterResponse = async result => {
    assert.equal(result.history_unchanged,true);
    await a.db.run("delete from subscription_occurrences where id=1");
  };
  await a.sync(1);
  a.afterResponse = null;
  assert.equal(a.pages.length,2);
  assert.deepEqual(a.pages.at(-1),{since:null,after_id:0});
  assert.deepEqual(await a.rows(1),original);
  await a.sync(1);
  const checkDates = async () => (await pg.admin.query(
    "select due_date::text,paid_at::text,created_at::text,updated_at::text from subscription_occurrences where id=1"
  )).rows[0];
  const before = await checkDates();
  await pg.admin.exec("update subscription_occurrences set expected_amount=12.41 where id=1");
  const after = await checkDates();
  assert.notEqual(after.updated_at,before.updated_at);
  assert.deepEqual(after,{...before,updated_at:after.updated_at});
  await pg.admin.exec("update subscription_occurrences set expected_amount=expected_amount where id=1");
  assert.deepEqual(await checkDates(),after);
  await a.sync(1);
  assert.deepEqual(await a.rows(1),[{id:1,money_cents:1241},original[1]]);
  await pg.admin.exec("update subscription_occurrences set expected_amount=45.06,updated_at=now() where id=1");
  await a.sync(1);
  assert.deepEqual(await a.rows(1),[{id:1,money_cents:4506},original[1]]);
  await pg.admin.exec("update subscriptions set workspace_id=2,updated_at=now() where id=1");
  await a.sync(1);
  await b.sync(2);
  assert.deepEqual(await a.rows(1),[]);
  assert.deepEqual(await b.rows(2),[{id:1,money_cents:4506},original[1],{id:3,money_cents:99999}]);
  assert.deepEqual(b.pages.at(-1),{since:null,after_id:0});
  await pg.admin.exec("delete from subscriptions where id=1");
  await b.sync(2);
  assert.deepEqual(await b.rows(2),[{id:3,money_cents:99999}]);
  await pg.admin.query("delete from workspace_members where user_id=$1",[other]);
  assert.match((await b.engine.syncNow(2)).error,/member/);
});
