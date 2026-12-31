import { createTestDriver } from "./helpers/node-sqlite-driver";
import { migrate } from "../schema";
import { computeAccountBalances, upsertMovementRows } from "../movement-store";
import { countOutbox, enqueueOp } from "../outbox";

const stamp = "2026-12-01T12:00:00.000Z";
function row(id: number) {
  return { id, workspace_id: 1, status: "posted", movement_type: "expense", source_account_id: 1,
    source_amount: "0.07", occurred_at: stamp, updated_at: stamp, client_dedupe_key: "fixture-" + id };
}

it("mantiene las filas y la cola al instalar índices sobre una base v4 existente", async () => {
  const db = createTestDriver();
  try {
    await migrate(db);
    await db.exec(`drop index movements_ws_dedupe_idx;
      drop index movements_ws_posted_source_idx;
      drop index movements_ws_posted_destination_idx;`);
    await db.run("insert into accounts(id,workspace_id,updated_at,data) values(1,1,?,?)", [stamp, '{"opening_balance":"10.00"}']);
    await upsertMovementRows(db, Array.from({ length:65 }, (_,i) => row(i+1)));
    await enqueueOp(db, { table:"movements", workspaceId:1, kind:"insert", rowId:1, fields:row(1), now:stamp });
    const old = await db.get("pragma user_version");
    await migrate(db);
    await migrate(db);
    expect(await db.get("pragma user_version")).toEqual(old);
    expect(await countOutbox(db)).toBe(1);
    expect(await computeAccountBalances(db,1)).toEqual([{ accountId:1,totalIn:0,totalOut:4.55,currentBalance:5.45 }]);
    const sql = "select id from movements where workspace_id=? and json_extract(data,'$.client_dedupe_key')=?";
    const plan = await db.all<{detail:string}>("explain query plan " + sql, [1, "fixture-64"]);
    expect(plan.some(p=>p.detail.includes("movements_ws_dedupe_idx"))).toBe(true);
    expect(await db.get(sql, [1, "fixture-64"])).toMatchObject({id:64});
    expect(await db.get(sql, [2, "fixture-64"])).toBeNull();
    await upsertMovementRows(db, [{ ...row(1),status:"pending" }, { ...row(2), destination_amount:"1.12",destination_account_id:1 }]);
    expect(await computeAccountBalances(db,1)).toEqual([{ accountId:1,totalIn:1.12,totalOut:4.48,currentBalance:6.64 }]);
  } finally { await db.close(); }
});

it("revierte todo el lote si la segunda sentencia de la página falla", async () => {
  const db = createTestDriver();
  try {
    await migrate(db);
    await db.exec("create trigger test_abort before insert on movements when new.id=34 begin select raise(abort, 'fixture'); end");
    const rows = Array.from({ length:65 }, (_,i) => row(i+1));
    await expect(db.transaction(tx => upsertMovementRows(tx,rows))).rejects.toThrow("fixture");
    expect(await db.get("select count(*) n from movements")).toMatchObject({n:0});
  } finally { await db.close(); }
});
