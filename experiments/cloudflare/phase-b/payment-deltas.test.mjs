import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { configureHistory } from "./http-control.mjs";

test("PostgreSQL scopes the last 16 changes to each active membership and preserves the old protocol", async t=>{
  const pg = await createTestServer();
  t.after(pg.close);
  const user=randomUUID(), other=randomUUID(), tx=pg.transportFor(user);
  await pg.addMember(1,user);
  await pg.addMember(1,other);
  await pg.addMember(2,other);
  await configureHistory(pg,user,tx,true,true);
  const run = q=>pg.admin.exec(q);
  await run(`INSERT INTO subscriptions(workspace_id) VALUES(1),(2);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      VALUES (1,'2025-01-01',19.29),(1,'2025-01-02',19.29),(2,'2025-01-03',99.99);`);
  const cursor={subscription_occurrences:{since:"2025-01-01T00:00:00Z"}};
  const read = (token=null,enabled=true,limit=100)=>tx.pullWithHistory(1,cursor,["accounts"],limit,token,enabled);
  const visible = await pg.asUser(user,()=>pg.db.query("SELECT user_id,workspace_id::int AS ws FROM lab_payment_versions"));
  assert.deepEqual(visible.rows,[{user_id:user,ws:1}]);
  await assert.rejects(pg.asUser(user,()=>pg.db.exec("DELETE FROM lab_payment_versions")),{code:"42501"});
  const original = (await read()).history_token;
  await run("BEGIN; DELETE FROM subscription_occurrences WHERE id=1; ROLLBACK");
  assert.equal((await read(original)).history_unchanged,true);
  await run("UPDATE subscription_occurrences SET expected_amount=17.91 WHERE id=1; DELETE FROM subscription_occurrences WHERE id=2");
  const result=await read(original);
  assert.equal(result.subscription_history,undefined);
  assert.deepEqual(result.history_delta.ids,[1,2]);
  assert.deepEqual(result.history_delta.deleted,[2]);
  assert.deepEqual(result.history_delta.rows.map(r=>[r.id,r.workspace_id,r.expected_amount]),[[1,1,"17.91"]]);
  assert.deepEqual((await read(original,false)).subscription_history.live_ids,[1]);
  assert.deepEqual((await read(original,true,1)).subscription_history.live_ids,[1]);
  for(let i=0;i<16;i++) await run(`UPDATE subscription_occurrences SET expected_amount=20.${10+i} WHERE id=1`);
  const bounded=await read(result.history_token);
  assert.deepEqual(bounded.history_delta.ids,[1]);
  assert.equal(bounded.history_delta.rows[0].expected_amount,"20.25");
  await run("INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(1,'2025-01-04',20.25)");
  assert.deepEqual((await read(result.history_token)).subscription_history.live_ids,[1,4]);
  const before=(await read()).history_token;
  await run("UPDATE subscription_occurrences SET subscription_id=2 WHERE id=1");
  assert.deepEqual((await read(before)).subscription_history.live_ids,[4]);
  const old=(await read()).history_token;
  await pg.admin.query("DELETE FROM workspace_members WHERE user_id=$1",[user]);
  await assert.rejects(read(old),{code:"42501"});
  await pg.addMember(1,user);
  assert.deepEqual((await read(old)).subscription_history.live_ids,[4]);
  const marker=(await read()).history_token;
  await run("TRUNCATE subscription_occurrences");
  assert.deepEqual((await read(marker)).subscription_history.live_ids,[]);
});

test("a one-payment edit uses one primary-key lookup with and without fresh PostgreSQL statistics", async t=>{
  const pg=await createTestServer();
  t.after(pg.close);
  const uid=randomUUID(), tx=pg.transportFor(uid);
  await pg.addMember(1,uid);
  await pg.admin.exec(`INSERT INTO subscriptions(workspace_id) VALUES(1);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      SELECT 1,date '2025-01-01'+i,19.29 FROM generate_series(1,10000) i`);
  await configureHistory(pg,uid,tx,true,true);
  // EXPLAIN of the PL/pgSQL wrapper hides the join. Extract the actual SELECT,
  // binding only its variables and removing the PL/pgSQL assignment.
  const source=await readFile(new URL("./payment-deltas.sql",import.meta.url),"utf8");
  const query=source.match(/with ids as \([\s\S]*?;/)?.[0];
  assert.ok(query);
  const sql=query.replace("into delta from","from").replace(/\bevents\b/g,"$1::jsonb")
    .replace(/\bstart_at\b/g,"$2").replace(/\bws\b/g,"$3").replace(/\bproof\b/g,"$4::text");
  for(const analyzed of [false,true]) {
    if (analyzed) await pg.admin.exec("ANALYZE subscription_occurrences");
    const plan=await pg.asUser(uid,()=>pg.db.query("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+sql,
      [JSON.stringify([{id:1}]),1,1,"fixture"]));
    const flatten=node=>[node,...(node.Plans??[]).flatMap(flatten)];
    const nodes=flatten(plan.rows[0]["QUERY PLAN"][0].Plan);
    const scans=nodes.filter(n=>n["Relation Name"]==="subscription_occurrences");
    assert.equal(scans.length,1);
    const [scan]=scans;
    assert.equal(scan["Index Name"],"subscription_occurrences_pkey");
    assert.equal(scan["Actual Rows"]*scan["Actual Loops"],1);
  }
});
