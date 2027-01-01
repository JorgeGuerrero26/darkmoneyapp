import { createMovementLocal, updateMovementLocal } from "../movement-writes";
import { addPoolIds, poolSize } from "../id-pool";
import { createTestDriver } from "./helpers/node-sqlite-driver";
import { migrate } from "../schema";
import { localDashboardMovements, selectLocalDashboardRows, toDashboardDayRow, toDashboardMovementRow } from "../../../features/dashboard/lib/localDashboardMovements";
import { categoryActivity, computeAccountBalances, dashboardRowsInRange, localIds, upsertMovementRows } from "../movement-store";
import { countOutbox, enqueueOp } from "../outbox";

const stamp = "2026-12-01T12:00:00.000Z";
function row(id: number) {
  return { id, workspace_id: 1, status: "posted", movement_type: "expense", source_account_id: 1,
    source_amount: "0.07", occurred_at: stamp, updated_at: stamp, client_dedupe_key: "fixture-" + id };
}

it("lee identificadores locales por espacio sin redondear enteros ni interpretar fallos como una lista vacía", async () => {
  const db = createTestDriver();
  try {
    await migrate(db);
    expect(await localIds(db,"subscription_occurrences",1)).toEqual([]);
    await db.exec(`insert into subscription_occurrences(id,workspace_id,updated_at,data)
      values(1,1,'a','{}'),(2,2,'a','{}'),(9007199254740991,1,'b','{}')`);
    expect((await localIds(db,"subscription_occurrences",1)).sort((a,b)=>a-b)).toEqual([1,Number.MAX_SAFE_INTEGER]);
    expect(await localIds(db,"subscription_occurrences",2)).toEqual([2]);
    await db.exec("insert into subscription_occurrences(id,workspace_id,updated_at,data) values(9007199254740993,1,'c','{}')");
    await expect(localIds(db,"subscription_occurrences",1)).rejects.toThrow("inválidos");
    await expect(localIds(db,"unregistered",1)).rejects.toThrow("no reflejada");
  } finally { await db.close(); }
});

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

it("filters the local dashboard by the exact interval and preserves the daily and category totals", async () => {
  const db = createTestDriver();
  const rows = [
    { ...row(1), occurred_at:"2026-10-02T04:59:59.999999Z", category_id:8 },
    { ...row(2), occurred_at:"2026-10-02T00:00:00-05:00", category_id:8, destination_amount:null, spend_type_id:9 },
    { ...row(3), occurred_at:"2026-10-02T05:00:00.000001Z", category_id:8, source_amount:null, destination_amount:"1.30" },
    { ...row(4), occurred_at:"2026-10-02T06:00:00Z", category_id:8, status:"pending" },
    { ...row(5), occurred_at:"2026-10-03T05:00:00Z", category_id:7, status:"voided" },
    { ...row(6), occurred_at:"2026-10-02T06:00:01Z", category_id:8, workspace_id:2 },
  ];
  const mine = rows.filter(r => r.workspace_id === 1);
  const day = { from:"2026-10-02T00:00:00-05:00", until:"2026-10-03T00:00:00-05:00", postedOnly:true };
  try {
    await migrate(db);
    await upsertMovementRows(db,rows);
    const result = await dashboardRowsInRange(db,1,day);
    expect(result.map(toDashboardDayRow)).toEqual(selectLocalDashboardRows(mine,day).map(toDashboardDayRow));
    expect(result.map(r=>r.id)).toEqual([3,2]);
    expect(result[0]).not.toHaveProperty("client_dedupe_key");
    for (const range of [{ from:day.from }, { ...day,postedOnly:false }]) {
      const projected = await dashboardRowsInRange(db,1,range);
      expect(projected.map(toDashboardMovementRow)).toEqual(localDashboardMovements(mine,range));
    }
    expect((await categoryActivity(db,1)).sort((a,b)=>a.category_id-b.category_id)).toEqual([
      { category_id:7, total:1, last:rows[4].occurred_at },
      { category_id:8, total:4, last:rows[3].occurred_at },
    ]);
  } finally { await db.close(); }
});

it("un ID reservado ya ocupado no reemplaza otra fila ni consume el ID al fallar", async () => {
  const db = createTestDriver();
  try {
    await migrate(db);
    await upsertMovementRows(db, [row(7), row(8)]);
    await addPoolIds(db, 2, "movements", [7]);
    const before = await db.all("select * from movements order by id");
    await expect(createMovementLocal(db, {
      workspaceId: 2, userId: "u2", fields: { occurred_at: stamp, movement_type: "expense", status: "posted" },
    })).rejects.toThrow(/unique/i);
    expect(await poolSize(db, 2, "movements")).toBe(1);
    for (const fields of [{ id: 8 }, { workspace_id: 2 }]) {
      await expect(updateMovementLocal(db, { workspaceId: 1, userId: "u1", id: 7, fields })).resolves.toBeNull();
    }
    expect(await db.all("select * from movements order by id")).toEqual(before);
    expect(await countOutbox(db)).toBe(0);
  } finally { await db.close(); }
});
