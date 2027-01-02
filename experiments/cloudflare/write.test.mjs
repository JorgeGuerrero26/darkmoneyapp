import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import "tsx/cjs";
import { server } from "./server.mjs";
import { write } from "./write.mjs";
import { writableTables } from "./columns.mjs";

const require = createRequire(import.meta.url);
const { SyncEngine } = require("../../lib/offline/sync-engine.ts");
const { createTestDriver } = require("../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal } = require("../../lib/offline/movement-writes.ts");
const { countOutbox } = require("../../lib/offline/outbox.ts");
const stamp = "2024-02-29T23:59:59.123456Z";
const move = { movement_type: "expense", occurred_at: stamp, source_account_id: 1, source_amount: "2.50" };
const insert = (table, row_id, fields) => ({ op_id: randomUUID(), workspace_id: 1, kind: "insert",
  row_id, table, fields, base_updated_at: null });
const group = (...ops) => {
  const group_id = randomUUID();
  return ops.map(o => ({ ...o, group_id, group_size: ops.length }));
};
async function setup(t,options={}) {
  const d = await server(options);
  t.after(d.close);
  const uid = randomUUID();
  await d.addMember(1, uid, "owner");
  await d.db.exec("INSERT INTO accounts(workspace_id,name) VALUES(1,'fixture'),(2,'other')");
  return { ...d, uid, a: d.transportFor(uid), b: d.transportFor(uid) };
}

test("parallel reservations, stale devices, replay, validation and scoped writes", async t => {
  const { a, b, db, transportFor, addMember } = await setup(t);
  for (const table of writableTables) {
    const ids = (await Promise.all([a,b,a,b].map(tx => tx.reserveIds(1,table,4)))).flat();
    assert.equal(new Set(ids).size, 16);
    assert.equal(Math.min(...ids), table === "accounts" ? 3 : 1);
  }
  await assert.rejects(a.reserveIds(1,"accounts",501), /400/);
  await assert.rejects(a.reserveIds(1,"sequences",1), /400/);
  await assert.rejects(a.pushBatch(Array.from({ length: 101 }, () => insert("movements",1,move))), /400/);
  for (const role of ["admin", "member", "viewer", "guest", "outside"]) {
    const uid = randomUUID();
    if (!["outside","guest"].includes(role)) await addMember(1, uid, role);
    const tx = transportFor(uid);
    const op = insert("accounts", role === "admin" ? 3 : 4, { name: role, workspace_id: 2, created_by_user_id: randomUUID() });
    if (["admin","member"].includes(role)) {
      const [r] = await tx.pushBatch([op]);
      assert.equal(r.row.workspace_id, 1);
      assert.equal(r.row.created_by_user_id, uid);
    } else {
      await assert.rejects(tx.pushBatch([op]), /403/);
      await assert.rejects(tx.reserveIds(1,"accounts",2), /403/);
    }
  }
  const op = insert("movements", 1, move);
  const pair = await Promise.all([a.pushBatch([op]), b.pushBatch([op])]);
  assert.equal(pair.flat().filter(x => x.replayed).length, 1);
  assert.equal((await b.pushBatch([{ ...op, fields: { ...move, source_amount: "99.00" } }]))[0].status, "rejected");
  const edits = ["1.25","8.10"].map(amount => ({ ...insert("movements",1,{ source_amount: amount }),
    kind: "update", base_updated_at: pair[0][0].row.updated_at }));
  const statuses = (await Promise.all([a.pushBatch([edits[0]]), b.pushBatch([edits[1]])])).flat().map(r => r.status);
  assert.deepEqual(statuses.sort(), ["applied","review"]);
  assert.equal((await a.pushBatch([{ ...edits[0], op_id: randomUUID(), kind: "delete" }]))[0].code, "edited_since");
  for (const fields of [{ source_account_id: 2 }, { source_amount: "12x" }, { "x) VALUES (1)--": 1 }]) {
    assert.equal((await b.pushBatch([insert("movements", 2, { ...move, ...fields })]))[0].status, "rejected");
  }
  assert.equal((await db.prepare("SELECT count(*) n FROM movements").first()).n, 1);
  const keyed = { ...move, client_dedupe_key: "same", fx_rate: 1e-8 };
  const [created] = await a.pushBatch([insert("movements", 2, keyed)]);
  assert.equal(created.row.fx_rate, "0.00000001");
  assert.equal((await b.pushBatch([insert("movements", 3, keyed)]))[0].status, "noop");
  const changed = { ...keyed, source_amount: "9.99" };
  assert.equal((await b.pushBatch([insert("movements", 4, changed)]))[0].code, "duplicate");
  await db.prepare("INSERT INTO accounts(workspace_id,id,name) VALUES(1,1000,'old')").run();
  await db.prepare("DELETE FROM accounts WHERE id=1000").run();
  assert.deepEqual(await b.reserveIds(1,"accounts",1), [1001]);
});

test("single transfers check both accounts, workspace, key and receipt in one D1 call", async t => {
  const { uid, a, b, db, metrics, addMember, transportFor } = await setup(t);
  await db.prepare("INSERT INTO accounts(workspace_id,name) VALUES(1,'second')").run();
  const fields = { ...move, movement_type: "transfer", destination_amount: "2.50",
    destination_account_id: 3, client_dedupe_key: "mobile" };
  const op = insert("movements", 1, fields);
  const [first] = await a.pushBatch([op]);
  assert.equal(first.status, "applied");
  assert.equal(metrics.at(-1).dbCalls, 1);
  assert.equal(metrics.at(-1).queries, 4);
  assert.equal((await b.pushBatch([op]))[0].replayed, true);
  assert.equal(metrics.at(-1).dbCalls, 1);
  assert.equal(metrics.at(-1).written, 0);
  const [again] = await b.pushBatch([insert("movements", 2, fields)]);
  assert.equal(again.status, "noop");
  assert.equal(again.row_id, 1);
  assert.equal(metrics.at(-1).dbCalls, 3);
  const [bad] = await a.pushBatch([insert("movements", 2, { ...fields, destination_account_id: 2 })]);
  assert.equal(bad.code, "dependency");
  assert.equal(metrics.at(-1).written, 0);
  const other = randomUUID();
  await addMember(2, other);
  const separate = { ...op, workspace_id: 2, row_id: 2, fields: { ...move, client_dedupe_key: "mobile", source_account_id: 2 } };
  const [created] = await transportFor(other).pushBatch([separate]);
  assert.equal(created.status, "applied");
  assert.equal(created.row.workspace_id, 2);
  await db.prepare("UPDATE workspace_members SET role='viewer' WHERE user_id=?").bind(uid).run();
  await assert.rejects(b.pushBatch([op]), /403/);
  await assert.rejects(b.pushBatch([{ ...op, group_id: randomUUID(), group_size: 2 }]), /403/);
  await assert.rejects(b.pushBatch([{ ...op, op_id: null }]), /403/);
  assert.equal((await db.prepare("SELECT count(*) n FROM movements").first()).n, 2);
});

for (const table of ["movements","accounts"]) test(`permission withdrawn before the ${table} batch blocks all mutations`, async t => {
  const { uid, db } = await setup(t);
  let batches = 0;
  const ctx = {
    ws: 1, uid, sql: (statement, ...args) => db.prepare(statement).bind(...args),
    db: { async batch(statements) {
      batches++;
      await db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(uid).run();
      return db.batch(statements);
    } },
  };
  const op = insert(table, 20, table === "movements" ? move : { name:"test" });
  await assert.rejects(write(ctx, "push_batch", { ops: [op] }),
    error => error.status === 403);
  assert.equal(batches, 1);
  assert.equal((await db.prepare("SELECT count(*) n FROM accounts").first()).n, 2);
  for (const table of ["movements", "sync_applied_ops", "revisions"]) {
    assert.equal((await db.prepare("SELECT count(*) n FROM " + table).first()).n, 0);
  }
});

test("D1 batch rolls back actual SQL errors at every position, business errors and receipts", async t => {
  const { a, b, db } = await setup(t);
  await db.exec([
    "INSERT INTO counterparties(workspace_id,name,type) VALUES(1,'fixture','person')",
    "INSERT INTO obligations(workspace_id,counterparty_id,principal_amount,direction) VALUES(1,1,'5.00','payable')",
  ].join(";\n"));
  const make = n => group(insert("movements", n, { ...move, movement_type: "obligation_payment", obligation_id: 1 }),
    insert("obligation_events", n, { event_type: "payment", event_date: "2024-02-29", obligation_id: 1, movement_id: n, amount: "2.50" }),
    insert("movements", n + 1, move));
  const counts = async () => (await db.batch(["movements","obligation_events","sync_applied_ops"].map(k =>
    db.prepare("SELECT count(*) n FROM " + k)))).map(r => r.results[0].n);
  for (const i of [0,1,2]) {
    const ops = make(10);
    const { table, row_id } = ops[i];
    await db.prepare(`CREATE TRIGGER fail BEFORE INSERT ON ${table} WHEN NEW.id=${row_id}
      BEGIN SELECT RAISE(ABORT,'CHECK constraint failed'); END`).run();
    assert.ok((await a.pushBatch(ops)).every(r => r.status === "rejected"));
    assert.deepEqual(await counts(), [0,0,0]);
    await db.prepare("DROP TRIGGER fail").run();
  }
  const ops = make(20);
  ops[1].fields.amount = "5.01";
  ops[0].fields.source_amount = "5.01";
  const separate = insert("accounts", 5, { name: "independent" });
  const result = await a.pushBatch([...ops, separate]);
  assert.deepEqual(result.map(x => x.code ?? x.status), ["group_failed","check_violation","group_failed","applied"]);
  assert.deepEqual(await counts(), [0,0,1]);
  ops[1].fields.amount = "2.50";
  assert.equal((await a.pushBatch(ops))[1].code, "check_violation"); // mismatched movement
  ops[0].fields.source_amount = "2.50";
  await a.pushBatch(ops); // Response discarded, client retries on another device.
  assert.ok((await b.pushBatch(ops)).every(r => r.replayed));
  assert.deepEqual(await counts(), [2,1,4]);
  const competing = (await Promise.all([a.pushBatch(make(30)), b.pushBatch(make(40))])).flat();
  assert.equal(competing.filter(r => r.status === "applied").length, 3);
  assert.deepEqual(await counts(), [4,2,7]);
});

test("cold SyncEngine, expired session, revoked access, separate device stores per identity", async t => {
  const { uid, a, b, db, transportFor, addMember } = await setup(t);
  const phone = createTestDriver();
  let clock = Date.now();
  const boot = (transport, store = phone) => new SyncEngine({ db: store, transport, now: () => clock });
  assert.equal((await boot(a).syncNow(1)).hydrated, true);
  const item = await createMovementLocal(phone, { workspaceId: 1, userId: uid, fields: { ...move, description: "fixture" }, nowIso: stamp });
  assert.ok(item);
  a.expire();
  assert.match((await boot(a).syncNow(1)).error, /401/);
  assert.equal(await countOutbox(phone), 1);
  await db.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(uid).run();
  clock += 3600000;
  assert.match((await boot(b).syncNow(1)).error, /403/);
  assert.equal(await countOutbox(phone), 1);
  const second = randomUUID();
  const clean = createTestDriver();
  await addMember(1, second);
  assert.equal((await boot(transportFor(second), clean).syncNow(1)).hydrated, true);
  assert.equal(await countOutbox(clean), 0);
  assert.equal((await clean.get("SELECT count(*) n FROM movements")).n, 0);
  await addMember(1, uid);
  clock += 3600000;
  assert.equal((await boot(b).syncNow(1)).applied, 1);
  assert.equal(await countOutbox(phone), 0);
});

test("single movement rolls back the revision and ledger if its receipt fails", async t => {
  const { a, db } = await setup(t);
  const op = insert("movements", 16, { ...move, client_dedupe_key:"once" });
  await db.prepare(`CREATE TRIGGER fail_receipt BEFORE INSERT ON sync_applied_ops
    BEGIN SELECT RAISE(ABORT,'CHECK constraint failed'); END`).run();
  assert.equal((await a.pushBatch([op]))[0].code, "check_violation");
  for (const table of ["movements","sync_applied_ops","revisions"]) {
    assert.equal((await db.prepare("SELECT count(*) n FROM " + table).first()).n, 0);
  }
  await db.prepare("DROP TRIGGER fail_receipt").run();
  await db.prepare("INSERT INTO revisions VALUES(1,9,'2099-12-31T23:59:59.999999Z')").run();
  const [created] = await a.pushBatch([op]);
  assert.equal(created.row.updated_at, "2100-01-01T00:00:00.000000Z");
  assert.equal(created.row.created_at, created.row.updated_at);
  const [second] = await a.pushBatch([insert("movements",17,move)]);
  assert.equal(second.row.updated_at, "2100-01-01T00:00:00.000001Z");
  assert.equal((await a.pushBatch([op]))[0].replayed,true);
  assert.equal((await db.prepare("SELECT version FROM revisions WHERE ws=1").first()).version, 11);
  const cursor = { movements:{since:created.row.updated_at,after_id:16} };
  assert.deepEqual((await a.pullChanges(1,cursor,["movements"],100)).tables.movements.rows.map(r => r.id),[17]);
});

test("simultaneous independent movements use unique ordered revisions and isolated receipts", async t => {
  const { a, b, db, addMember, transportFor } = await setup(t);
  const ops = Array.from({length:12}, (_,i) => insert("movements",i+1,{...move,client_dedupe_key:"fixture-"+i}));
  const rows = (await Promise.all(ops.map((op,i) => (i%2 ? a : b).pushBatch([op])))).flat();
  assert.equal(new Set(rows.map(r=>r.row.updated_at)).size,ops.length);
  assert.ok(rows.every(r=>r.status==="applied" && r.row.source_amount==="2.50"));
  const other = randomUUID();
  await addMember(1,other,"member");
  const [own] = await transportFor(other).pushBatch([{ ...ops[0], row_id:100, fields:move }]);
  assert.equal(own.row.created_by_user_id,other);
  assert.equal(own.replayed,undefined);
  for (const table of ["movements","sync_applied_ops"]) {
    assert.equal((await db.prepare("SELECT count(*) n FROM " + table).first()).n,13);
  }
  assert.equal((await db.prepare("SELECT version FROM revisions WHERE ws=1").first()).version,13);
});

test("independent queue uses bounded batches with ordered receipts and unchanged replay semantics",async t=>{
  const {a,b,db,metrics,uid}=await setup(t,{batchMovements:true});
  const ops=Array.from({length:100},(_,i)=>insert("movements",i+1,{...move,client_dedupe_key:"offline-"+i}));
  const saved=await a.pushBatch(ops);
  assert.deepEqual(saved.map(r=>r.op_id),ops.map(op=>op.op_id));
  assert.ok(saved.every((r,i)=>r.status==="applied" && r.row.id===i+1 && r.row.source_amount==="2.50"));
  assert.ok(saved.every((r,i)=>i===0 || r.row.updated_at>saved[i-1].row.updated_at));
  assert.equal(metrics.at(-1).dbCalls,10);
  assert.equal(metrics.at(-1).queries,400);
  const replay=await b.pushBatch(ops);
  assert.deepEqual(replay,saved.map(r=>({...r,replayed:true})));
  assert.equal(metrics.at(-1).written,0);
  const changed=await b.pushBatch([{...ops[0],fields:{...move,source_amount:"2.51"}},ops[1],insert("movements",101,move)]);
  assert.equal(changed[0].code,"invalid_op");
  assert.equal(changed[1].replayed,true);
  assert.equal(changed[2].status,"applied");
  await db.prepare("update workspace_members set role='viewer' where user_id=?").bind(uid).run();
  await assert.rejects(a.pushBatch([ops[0],insert("movements",102,move)]),/403/);
  for(const table of ["movements","sync_applied_ops"]) assert.equal((await db.prepare("select count(*) n from "+table).first()).n,101);
  assert.equal((await db.prepare("select version from revisions where ws=1").first()).version,101);
});

test("one bad insert cannot discard neighbors, turn a conflict into a duplicate or split an atomic group",async t=>{
  const {a,db}=await setup(t,{batchMovements:true});
  const key={...move,client_dedupe_key:"same"};
  const ops=[key,key,{...key,source_amount:"9.99"},{...move,source_account_id:2},move]
    .map((fields,i)=>insert("movements",i+1,fields));
  const result=await a.pushBatch(ops);
  assert.deepEqual(result.map(r=>r.code??r.status),["applied","noop","duplicate","dependency","applied"]);
  assert.equal(result[1].row_id,1);
  const pair=group(insert("movements",6,move),insert("movements",7,{...move,source_account_id:2}));
  const mixed=await a.pushBatch([...pair,insert("movements",8,move)]);
  assert.deepEqual(mixed.map(r=>r.status),["rejected","rejected","applied"]);
  await db.prepare(`create trigger stop_receipt before insert on sync_applied_ops
    when json_extract(new.result,'$.row_id')=10 begin select raise(abort,'CHECK constraint failed'); end`).run();
  const partial=await a.pushBatch([9,10,11].map(i=>insert("movements",i,move)));
  assert.deepEqual(partial.map(r=>r.code??r.status),["applied","check_violation","applied"]);
  const ids=(await db.prepare("select id from movements order by id").all()).results.map(r=>r.id);
  assert.deepEqual(ids,[1,5,8,9,11]);
  assert.equal((await db.prepare("select count(*) n from sync_applied_ops").first()).n,6);
});

test("interrupted or revoked second chunk is retried only with the same receipts after reauthorization",async t=>{
  const {a,uid,db,addMember}=await setup(t,{batchMovements:true});
  for (const revoke of [false,true]) {
    const ops=Array.from({length:12},(_,i)=>insert("movements",(revoke?21:1)+i,move));
    let calls=0;
    const ctx={ws:1,uid,batchMovements:true,sql:(statement,...args)=>db.prepare(statement).bind(...args),
      db:{batch:async statements=>{
        if(++calls===2) {
          if(!revoke) throw Error("ambiguous network");
          await db.prepare("delete from workspace_members where user_id=?").bind(uid).run();
        }
        return db.batch(statements);
      }}};
    await assert.rejects(write(ctx,"push_batch",{ops}),e=>revoke?e.status===403:/ambiguous/.test(e.message));
    assert.equal(calls,2);
    if(revoke) await addMember(1,uid);
    const retry=await a.pushBatch(ops);
    assert.ok(retry.every((r,i)=>r.status==="applied" && !!r.replayed===(i<10)));
  }
  for(const table of ["movements","sync_applied_ops"]) assert.equal((await db.prepare("select count(*) n from "+table).first()).n,24);
});

test("linked movements stay on the general path even next to independent inserts",async t=>{
  const {a,db,metrics}=await setup(t,{batchMovements:true});
  await db.prepare("INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date) VALUES(1,'fixture','2.50','monthly','2024-02-01')").run();
  const batch=await a.pushBatch([insert("movements",1,{...move,subscription_id:1}),insert("movements",2,move)]);
  assert.deepEqual(batch.map(r=>r.status),["applied","applied"]);
  assert.equal(batch[0].row.subscription_id,1);
  assert.ok(metrics.at(-1).dbCalls>1);
});

test("two devices recovering a lost batch reply get one receipt per user and movement",async t=>{
  const {a,b,db,uid,addMember,transportFor}=await setup(t,{batchMovements:true});
  const ops=Array.from({length:10},(_,i)=>insert("movements",1+i,{...move,client_dedupe_key:"lost-"+i}));
  const ctx={ws:1,uid,batchMovements:true,sql:(statement,...args)=>db.prepare(statement).bind(...args),
    db:{batch:async statements=>{
      await db.batch(statements);
      throw Error("lost after commit");
    }}};
  await assert.rejects(write(ctx,"push_batch",{ops}),/lost after commit/);
  const [first,second]=await Promise.all([a.pushBatch(ops),b.pushBatch(ops)]);
  assert.deepEqual(first,second);
  assert.ok(first.every((r,i)=>r.replayed && r.row.id===i+1 && r.row.created_by_user_id===uid));
  const peer=randomUUID();
  await addMember(1,peer,"member");
  const own=await transportFor(peer).pushBatch(ops.map(op=>({...op,row_id:op.row_id+10,fields:move})));
  assert.ok(own.every((r,i)=>!r.replayed && r.row.id===i+11 && r.row.created_by_user_id===peer));
  for(const table of ["movements","sync_applied_ops"]) assert.equal((await db.prepare("select count(*) n from "+table).first()).n,20);
  assert.equal((await db.prepare("select version from revisions where ws=1").first()).version,20);
});
