import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "tsx/cjs";
import { server } from "./server.mjs";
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

test("D1 local agrupa las reservas, respeta permisos y conserva los IDs de clientes antiguos", async t => {
  const d = await server();
  t.after(d.close);
  const user = randomUUID(), viewer = randomUUID();
  await d.addMember(1,user);
  await d.addMember(1,viewer,"viewer");
  const tx = d.transportFor(user);
  await assert.rejects(d.transportFor(viewer).reserveIdBlocks(1,{accounts:1}),/403/);
  await assert.rejects(tx.reserveIdBlocks(2,{accounts:1}),/403/);
  for (const input of [null,{},[],{accounts:201},{accounts:0},{accounts:"1"},{accounts:1.2},{accounts:1,unknown:1}]) {
    await assert.rejects(tx.reserveIdBlocks(1,input),/400/);
  }
  assert.equal((await d.db.prepare("SELECT count(*) n FROM sequences").first()).n,0);
  await d.db.prepare("INSERT INTO accounts(workspace_id,name) VALUES(1,'fixture')").run();
  const lost = await tx.reserveIdBlocks(1,{accounts:2,movements:2});
  assert.deepEqual(lost.accounts,[2,3]);
  const [old, a, b] = await Promise.all([
    tx.reserveIds(1,"accounts",2),
    tx.reserveIdBlocks(1,{accounts:2,movements:2}),
    d.transportFor(user).reserveIdBlocks(1,{movements:2,accounts:2}),
  ]);
  assert.equal(new Set([...old,...lost.accounts,...a.accounts,...b.accounts]).size,8);
  assert.equal(new Set([...lost.movements,...a.movements,...b.movements]).size,6);
  const db = createTestDriver();
  t.after(() => db.close());
  d.metrics.length = 0;
  const engine = new SyncEngine({db,transport:tx});
  assert.equal((await engine.syncNow(1)).error,null);
  const rows = await db.all("select table_name,id from id_pool where workspace_id=1");
  assert.equal(rows.length,2800);
  assert.equal(new Set(rows.map(r=>r.table_name+"/"+r.id)).size,2800);
  assert.equal(d.metrics.filter(r=>r.path==="reserve_id_blocks").length,1);
  assert.equal(d.metrics.filter(r=>r.path==="reserve_ids").length,0);
  tx.expire();
  await assert.rejects(tx.reserveIdBlocks(1,{accounts:1}),/401/);
});

test("D1 revierte el lote completo si una secuencia supera el rango seguro", async t => {
  const d = await server();
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1,uid);
  await d.db.prepare("INSERT INTO sequences(name,last_id) VALUES('movements',9007199254740991)").run();
  const tx = d.transportFor(uid);
  await assert.rejects(tx.reserveIdBlocks(1,{accounts:2,movements:1}));
  assert.deepEqual(await tx.reserveIds(1,"accounts",1),[1]);
});
