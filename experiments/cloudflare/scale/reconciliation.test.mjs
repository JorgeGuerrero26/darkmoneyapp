import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";

test("transactional movement version, access, old RPC and full repair", async t => {
  const pg = await createTestServer();
  t.after(pg.close);
  const user = randomUUID(), other = randomUUID();
  await pg.addMember(1,user);
  await pg.addMember(2,user);
  await pg.addMember(1,other);
  await pg.admin.exec(await readFile(new URL("../../../supabase/migrations/20261231103000_sync_live_ids_since.sql",import.meta.url),"utf8"));
  await pg.admin.exec(`INSERT INTO accounts(workspace_id,name) VALUES(1,'one'),(2,'two');
    INSERT INTO movements(workspace_id,movement_type,occurred_at) VALUES(1,'expense',now()),(2,'income',now())`);
  const read = (uid,ws,token=null) => pg.asUser(uid,async () => (await pg.db.query(
    "SELECT public.sync_live_ids_since($1,ARRAY['accounts','movements'],$2) r",[ws,token])).rows[0].r);
  const first = await read(user,1);
  assert.deepEqual(first.ids,{ accounts:[1],movements:[1] });
  assert.equal(first.movements_unchanged,false);
  assert.match(first.movement_token,/^[0-9a-f]{64}$/);
  const token = first.movement_token;
  const check = () => read(user,1,token);
  assert.equal((await check()).movements_unchanged,true);
  assert.deepEqual((await check()).ids,{ accounts:[1] });
  assert.deepEqual((await read(other,1,token)).ids.movements,[1]);
  assert.deepEqual((await read(user,2,token)).ids.movements,[2]);
  await assert.rejects(read(other,2,token),/not a workspace member/);
  await assert.rejects(pg.asUser(user,()=>pg.db.exec("DELETE FROM sync_movement_versions")),/permission denied/);
  const access = await pg.admin.query(`SELECT
    has_function_privilege('anon','public.sync_live_ids_since(bigint,text[],text)','execute') AS anon,
    has_function_privilege('authenticated','private.invalidate_movement_ids()','execute') AS direct`);
  assert.deepEqual(access.rows[0], { anon:false, direct:false });
  await pg.admin.exec("BEGIN; DELETE FROM movements WHERE id=1; ROLLBACK;");
  assert.equal((await check()).movements_unchanged,true);
  await pg.admin.exec("UPDATE movements SET id=DEFAULT WHERE id=1");
  assert.deepEqual((await check()).ids.movements,[3]);
  const moved = await read(user,1);
  await pg.admin.exec("UPDATE movements SET workspace_id=2 WHERE id=3");
  assert.deepEqual((await read(user,1,moved.movement_token)).ids.movements,[]);
  const before = await read(user,2);
  await pg.admin.exec("DELETE FROM movements WHERE id=3");
  assert.deepEqual((await read(user,2,before.movement_token)).ids.movements,[2]);
  const prior = await read(user,1);
  await pg.admin.query("DELETE FROM workspace_members WHERE workspace_id=1 AND user_id=$1",[user]);
  await assert.rejects(check(),/not a workspace member/);
  await pg.addMember(1,user);
  assert.equal((await read(user,1,prior.movement_token)).movements_unchanged,false);
  assert.deepEqual(await pg.transportFor(user).liveIds(2,["movements"]),{movements:[2]});
  const full = await read(user,2);
  await pg.admin.exec("TRUNCATE movements CASCADE");
  assert.deepEqual((await read(user,2,full.movement_token)).ids.movements,[]);
  await pg.admin.exec("DELETE FROM sync_movement_versions");
  const repair = await read(user,2,full.movement_token);
  assert.deepEqual(repair.ids.movements,[]);
  assert.equal(repair.movement_token,null);
});
