import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { server } from "./server.mjs";
import { installHistoryVersions } from "./schema.mjs";

const since = "2025-01-01T00:00:00.000000Z";
const stamp = "2040-01-01T12:00:00.999999Z";
const subscription = ws => `INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
  VALUES(${ws},'fixture','19.29','monthly','2025-01-01')`;
const payment = (id,day) => `INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount,updated_at)
  VALUES(${id},'2025-01-0${day}','19.29','${stamp}')`;

test("history proofs follow permissions, timestamps, both parents, rollbacks and cascades",async t=>{
  const d = await server({historyVersions:true});
  t.after(d.close);
  const uid = randomUUID(), other = randomUUID();
  await d.addMember(1,uid);
  await d.addMember(1,other,"viewer");
  await d.addMember(2,other);
  const run = query=>d.db.prepare(query).run();
  for (const q of [subscription(1),subscription(1),subscription(2),payment(1,1),payment(1,2),payment(3,3)]) await run(q);
  const read = (token=null,user=uid,ws=1,cursor={since},limit=100,tables=["accounts"]) =>
    d.transportFor(user,{historyVersions:true}).pullChanges(ws,{subscription_occurrences:cursor},tables,limit,token);
  const first = await read();
  assert.match(first.history_token,/^[a-f0-9]{64}$/);
  assert.deepEqual(first.subscription_history.live_ids,[1,2]);
  async function stable(token,user=uid,ws=1) {
    const result = await read(token,user,ws);
    assert.equal(result.history_token,token);
    assert.equal(result.history_unchanged,true);
    assert.equal(result.subscription_history,undefined);
    assert.equal(d.metrics.at(-1).dbCalls,1);
  }
  let marker = first.history_token;
  await stable(marker);
  await installHistoryVersions(d.db);
  await stable(marker);
  assert.equal((await read(marker,other)).history_unchanged,false);
  assert.equal((await read(marker,other,2)).history_unchanged,false);
  assert.equal((await read(marker,uid,1,{})).history_unchanged,false);
  await assert.rejects(read("malformed"),/400/);
  await assert.rejects(read(marker,uid,2),/403/);
  const partial = await read(null,uid,1,{},1);
  assert.equal(partial.history_token,null);
  assert.equal(partial.subscription_history.has_more,true);
  const direct = await read(marker,uid,1,{},1,["subscriptions"]);
  assert.equal(direct.tables.subscriptions.has_more,true);
  assert.equal(direct.history_token,undefined);
  await assert.rejects(d.db.batch([d.db.prepare("DELETE FROM subscription_occurrences WHERE id=1"),
    d.db.prepare(payment(1,2))]),/UNIQUE/);
  await run("UPDATE subscription_occurrences SET expected_amount='77.77' WHERE id=3");
  await stable(marker);
  async function change(q,ids,cursor={since}) {
    const info = await run(q);
    const result = await read(marker,uid,1,cursor);
    assert.equal(result.history_unchanged,false);
    assert.notEqual(result.history_token,marker);
    assert.deepEqual(result.subscription_history.live_ids,ids);
    marker = result.history_token;
    await stable(marker);
    return {page:result.subscription_history,written:info.meta.rows_written};
  }
  const edited = await change("UPDATE subscription_occurrences SET expected_amount='19.36' WHERE id=1",
    [1,2],{since:stamp,after_id:2});
  assert.deepEqual(edited.page.rows.map(r=>[r.id,r.expected_amount,r.updated_at]),[[1,"19.36","2040-01-01T12:00:01.000000Z"]]);
  t.diagnostic(JSON.stringify({members:2,updatedRows:edited.written}));
  await change(payment(2,4),[1,2,4]);
  const before = (await read(null,other,2)).history_token;
  await change("UPDATE subscription_occurrences SET subscription_id=3 WHERE id=1",[2,4]);
  assert.deepEqual((await read(before,other,2)).subscription_history.live_ids,[1,3]);
  await change("UPDATE subscriptions SET workspace_id=2 WHERE id=2",[2]);
  await change("UPDATE subscriptions SET workspace_id=1 WHERE id=2",[2,4]);
  await change("DELETE FROM subscriptions WHERE id=1",[4]);
  await change("DELETE FROM subscription_occurrences WHERE id=4",[]);
  await change(subscription(1),[]);
  await d.db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(uid).run();
  await assert.rejects(read(marker),/403/);
  await d.addMember(1,uid);
  assert.equal((await read(marker)).history_unchanged,false);
});

test("a versioned client can read from a worker without proof support",async t=>{
  const d = await server();
  t.after(d.close);
  const user = randomUUID();
  await d.addMember(1,user);
  await d.db.prepare(subscription(1)).run();
  await d.db.prepare(payment(1,1)).run();
  const reply = await d.transportFor(user,{historyVersions:true}).pullChanges(1,
    {subscription_occurrences:{since}},["subscriptions"],50,"a".repeat(64));
  assert.equal(reply.history_unchanged,undefined);
  assert.deepEqual(reply.subscription_history.live_ids,[1]);
});

test("a stable mark skips both history scans and rotations scale with members", async t => {
  const d = await server({historyVersions:true});
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1,uid);
  await d.db.prepare(subscription(1)).run();
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<10000)
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount,updated_at)
    SELECT 1,date('2024-01-01','+'||i||' days'),'19.29',? FROM seq`).bind(since).run();
  const client = d.transportFor(uid,{historyVersions:true});
  const read = token=>client.pullChanges(1,{subscription_occurrences:{since,after_id:10000}},["accounts"],100,token);
  const full = await read();
  const cold = d.metrics.at(-1).read;
  assert.equal(full.subscription_history.live_ids.length,10000);
  assert.equal((await read(full.history_token)).history_unchanged,true);
  const warm = d.metrics.at(-1).read;
  assert.ok(cold>=10000);
  assert.ok(warm<100, String(warm));
  const writes = [];
  for (let i=1;i<=7;i++) {
    if (i>1) await d.addMember(1,randomUUID());
    const result = await d.db.prepare("UPDATE subscription_occurrences SET expected_amount=? WHERE id=1")
      .bind("19.3"+i).run();
    writes.push(result.meta.rows_written);
  }
  assert.equal(writes[6]-writes[0],6);
  t.diagnostic(JSON.stringify({cold,warm,writes}));
});

test("bounded payment changes skip the full list only for a verified member and retained version", async t=>{
  const d = await server({historyDeltas:true});
  t.after(d.close);
  const user=randomUUID(), other=randomUUID();
  await d.addMember(1,user);
  await d.addMember(1,other);
  await d.addMember(2,other);
  const run = q=>d.db.prepare(q).run();
  for (const q of [subscription(1),subscription(2),payment(1,1),payment(1,2),payment(2,3)]) await run(q);
  const read = (token=null,uid=user,ws=1,limit=100,enabled=true) =>
    d.transportFor(uid,{historyVersions:true,historyDeltas:enabled}).pullChanges(ws,
      {subscription_occurrences:{since}},["accounts"],limit,token);
  const original = (await read()).history_token;
  await run("UPDATE subscription_occurrences SET expected_amount='17.91' WHERE id=1");
  await run("DELETE FROM subscription_occurrences WHERE id=2");
  const result = await read(original);
  assert.equal(result.subscription_history,undefined);
  assert.equal(result.history_unchanged,false);
  assert.equal(result.history_delta.base,original);
  assert.deepEqual(result.history_delta.ids,[1,2]);
  assert.deepEqual(result.history_delta.deleted,[2]);
  assert.deepEqual(result.history_delta.rows.map(r=>[r.id,r.workspace_id,r.expected_amount]),[[1,1,"17.91"]]);
  assert.equal(d.metrics.at(-1).dbCalls,1);
  assert.equal((await read(result.history_token)).history_unchanged,true);
  assert.deepEqual((await read(original,user,1,100,false)).subscription_history.live_ids,[1]);
  assert.deepEqual((await read(original,user,1,1)).subscription_history.live_ids,[1]);
  assert.deepEqual((await read(original,other)).subscription_history.live_ids,[1]);
  assert.deepEqual((await read(original,other,2)).subscription_history.live_ids,[3]);
  await assert.rejects(read(original,user,2),/403/);
  await assert.rejects(d.db.batch([d.db.prepare("DELETE FROM subscription_occurrences WHERE id=1"),
    d.db.prepare(payment(2,3))]),/UNIQUE/);
  assert.equal((await read(result.history_token)).history_unchanged,true);
  for(let i=0;i<16;i++) await run(`UPDATE subscription_occurrences SET expected_amount='20.${10+i}' WHERE id=1`);
  const bounded = await read(result.history_token);
  assert.deepEqual(bounded.history_delta.ids,[1]);
  assert.equal(bounded.history_delta.rows[0].expected_amount,"20.25");
  await run(payment(1,4));
  assert.deepEqual((await read(result.history_token)).subscription_history.live_ids,[1,4]);
  const move = (await read()).history_token, target=(await read(null,other,2)).history_token;
  await run("UPDATE subscription_occurrences SET subscription_id=2 WHERE id=1");
  assert.deepEqual((await read(move)).subscription_history.live_ids,[4]);
  assert.deepEqual((await read(target,other,2)).subscription_history.live_ids,[1,3]);
  const before=(await read()).history_token;
  await run("DELETE FROM subscriptions WHERE id=1");
  assert.deepEqual((await read(before)).subscription_history.live_ids,[]);
  await d.db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(user).run();
  await assert.rejects(read(before),/403/);
});
