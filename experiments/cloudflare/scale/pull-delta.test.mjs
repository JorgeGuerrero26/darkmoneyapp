import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";

const migration = new URL("../../../supabase/migrations/20261231160000_pull_changes_delta.sql",import.meta.url);

test("delta matches the old RPCs at the same instant, including ties, RLS and history",async t => {
  const pg = await createTestServer();
  t.after(pg.close);
  const uid = randomUUID();
  const outsider = randomUUID();
  await pg.addMember(1,uid);
  await pg.addMember(2,outsider);
  await pg.admin.exec(await readFile(migration,"utf8"));
  const names = (await pg.admin.query("select table_name from sync_tables order by 1")).rows.map(r=>r.table_name);
  assert.equal(names.length,13);
  const stamp = "2025-01-01T12:34:56.123456Z";
  const cursors = Object.fromEntries([...names,"subscription_occurrences"].map(name=>[name,{since:stamp,after_id:0}]));
  await pg.admin.exec(`
    INSERT INTO counterparties(workspace_id) VALUES(1);
    INSERT INTO recurring_income(workspace_id) VALUES(1);
    INSERT INTO subscriptions(workspace_id) VALUES(1),(2);
    INSERT INTO recurring_income_occurrences(workspace_id,recurring_income_id,expected_date,amount,currency_code,status)
      VALUES(1,1,'2025-01-01',12345.6789,'PEN','pending');
    INSERT INTO obligations(workspace_id,counterparty_id) VALUES(1,1);
    INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
      VALUES(1,'2025-01-02',9.70),(1,'2025-01-03',0.01),(2,'2025-01-04',999.99);
    INSERT INTO movements(workspace_id,movement_type,occurred_at,updated_at,source_amount)
      SELECT 1,'expense',now(),'${stamp}',0.01 FROM generate_series(1,3);
    INSERT INTO movements(workspace_id,movement_type,occurred_at,source_amount) VALUES(2,'expense',now(),999.99);
  `);
  for (const table of ["accounts","categories","counterparty_roles","spend_types","budgets","movement_templates","workspace_financial_goals"]) {
    await pg.admin.exec(`INSERT INTO public.${table}(workspace_id) VALUES(1)`);
  }
  // now() and the visibility snapshot are identical for both implementations.
  async function compare(input,tables=null,limit=1000,history=true) {
    const [result] = await pg.asUser(uid,async () => (await pg.db.query(`
      SELECT public.pull_changes(1,$1::jsonb,$2::text[],$3) AS original,
             public.pull_changes_delta(1,$1::jsonb,$2::text[],$3,$4) AS actual,
             public.pull_subscription_occurrences(1,$1::jsonb->'subscription_occurrences',$3) AS child
    `,[JSON.stringify(input),tables,limit,history])).rows);
    const { subscription_history:child,...direct } = result.actual;
    assert.deepEqual(direct,result.original);
    const bundled = history && !!input.subscription_occurrences?.since &&
      !Object.values(direct.tables).some(p=>p.has_more);
    assert.deepEqual(child,bundled ? result.child : undefined);
    return result.actual;
  }
  const full = await compare({});
  assert.equal(Object.keys(full.tables).length,names.length);
  const all = await compare(cursors);
  for (const name of names) assert.ok(all.tables[name].rows.length,name);
  assert.equal(all.tables.recurring_income_occurrences.rows[0].amount,"12345.6789");
  assert.equal(all.tables.movements.rows.length,3);
  assert.deepEqual(all.subscription_history.live_ids,[1,2]);
  assert.equal(all.subscription_history.rows[0].expected_amount,"9.70");
  const page = await compare(cursors,["movements"],1);
  assert.equal(page.tables.movements.has_more,true);
  const next = await compare({...cursors,movements:page.tables.movements.next},["movements"],1);
  assert.equal(next.tables.movements.rows[0].id,2);
  const tail = await compare({...cursors,movements:next.tables.movements.next},["movements"],1);
  assert.equal(tail.tables.movements.rows[0].id,3);
  assert.equal(tail.subscription_history.has_more,true);
  const done = Object.fromEntries(names.map(name=>[name,all.tables[name].next]));
  done.subscription_occurrences = all.subscription_history.next;
  const empty = await compare(done);
  assert.ok(Object.values(empty.tables).every(p=>!p.has_more && !p.rows.length));
  await compare(done,[],0,false);
  await compare({...done,accounts:{since:null,after_id:0}},["accounts","unknown","accounts","categories"],null);
  await compare({...done,movements:{since:stamp,after_id:3}},["movements"],5001,false);
  await pg.admin.exec("DELETE FROM subscription_occurrences WHERE id=1; UPDATE categories SET name='changed',updated_at=now() WHERE workspace_id=1");
  const changed = await compare(done);
  assert.equal(changed.tables.categories.rows[0].name,"changed");
  assert.deepEqual(changed.subscription_history.live_ids,[2]);
  const denied = user=>pg.asUser(user,()=>pg.db.query("select public.pull_changes_delta(1,$1::jsonb,null,1000,true)",[JSON.stringify(done)]));
  await assert.rejects(denied(outsider),{code:"42501"});
  await pg.admin.query("delete from workspace_members where user_id=$1",[uid]);
  await assert.rejects(denied(uid),{code:"42501"});
  const rights = await pg.admin.query("select has_function_privilege('anon','public.pull_changes_delta(bigint,jsonb,text[],integer,boolean)','execute') ok");
  assert.equal(rights.rows[0].ok,false);
});
