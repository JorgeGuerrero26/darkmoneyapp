import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../lib/offline/__tests__/helpers/pglite-server.ts";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { SyncEngine } = require("../../lib/offline/sync-engine.ts");

test("reservas de dos teléfonos, cliente antiguo, sesión sin acceso y respuesta perdida", async t => {
  const pg = await createTestServer();
  t.after(pg.close);
  const sql = await readFile(new URL("../../supabase/migrations/20261230141000_reserve_id_blocks.sql",import.meta.url),"utf8");
  await pg.admin.exec(sql);
  const owner = randomUUID(), guest = randomUUID();
  await pg.addMember(1,owner);
  const reserve = (user,ws,counts) => pg.asUser(user,async () => (await pg.db.query(
    "select public.reserve_id_blocks($1,$2::jsonb) blocks",[ws,JSON.stringify(counts)])).rows[0].blocks);
  await assert.rejects(reserve(guest,1,{accounts:1}),{code:"42501"});
  await assert.rejects(reserve(owner,2,{accounts:1}),{code:"42501"});
  for (const input of [null,{},[],{accounts:201},{accounts:0},{accounts:"1"},{unknown:1},{accounts:1.2}]) {
    await assert.rejects(reserve(owner,1,input),{code:"22023"});
  }
  const priv = await pg.admin.query("select has_function_privilege('anon','public.reserve_id_blocks(bigint,jsonb)','execute') allowed");
  assert.equal(priv.rows[0].allowed,false);
  const lost = await reserve(owner,1,{movements:200});
  const calls = [0,0,0];
  const phones = calls.map((_,i) => {
    const db = createTestDriver();
    t.after(() => db.close());
    const tx = pg.transportFor(owner);
    const transport = { ...tx, reserveIds:(...args) => { calls[i]++; return tx.reserveIds(...args); } };
    if (i !== 2) transport.reserveIdBlocks = (ws,counts) => { calls[i]++; return reserve(owner,ws,counts); };
    return { db,engine:new SyncEngine({db,transport}) };
  });
  for (let cycle=0;cycle<2;cycle++) {
    const reports = await Promise.all(phones.map(p=>p.engine.syncNow(1)));
    assert.equal(reports.every(r=>!r.error && r.hydrated),true);
    assert.deepEqual(calls,[1,1,14]);
  }
  const ids = new Set(lost.movements.map(id => "movements/"+id));
  for (const {db} of phones) {
    const rows = await db.all("select table_name,id from id_pool where workspace_id=1");
    assert.equal(rows.length,2800);
    assert.equal(new Set(rows.map(r=>r.table_name)).size,14);
    for (const row of rows) {
      const key = row.table_name+"/"+row.id;
      assert.ok(!ids.has(key));
      ids.add(key);
    }
  }
  t.diagnostic(JSON.stringify({ reservations:calls, unique:ids.size }));
});
