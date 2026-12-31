import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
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
  `);
  await pg.admin.exec(await migration("20261231160000_pull_changes_delta.sql"));
  await pg.admin.exec(await migration("20261231164600_subscription_history_versions.sql"));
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
  assert.equal(updated.subscription_history.rows[0].expected_amount,"9.99");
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
