import { SyncEngine } from "../sync-engine";
import { DIRECT_MIRRORED_TABLES } from "../schema";
import { countOutbox, enqueueOp, listSendable } from "../outbox";
import { createTestDriver } from "./helpers/node-sqlite-driver";
import type { PullResponse, PushResult, SyncTransport } from "../sync-types";

const NOW = Date.parse("2026-12-01T12:00:00Z");
function transport(): jest.Mocked<SyncTransport> {
  return {
    reserveIds: jest.fn<ReturnType<SyncTransport["reserveIds"]>, Parameters<SyncTransport["reserveIds"]>>(async () => []),
    pullChanges: jest.fn<ReturnType<SyncTransport["pullChanges"]>, Parameters<SyncTransport["pullChanges"]>>(async (_ws, cursors, tables) => ({
      server_time: new Date(NOW).toISOString(),
      tables: Object.fromEntries(tables.map((table) => [table, { rows: [], has_more: false, next: cursors[table] }])),
    })),
    liveIds: jest.fn<ReturnType<SyncTransport["liveIds"]>, Parameters<SyncTransport["liveIds"]>>(async () => ({})),
    pushBatch: jest.fn<ReturnType<SyncTransport["pushBatch"]>, Parameters<SyncTransport["pushBatch"]>>(async (ops) => ops.map<PushResult>((op) => ({ op_id: op.op_id, status: "noop" }))),
  };
}
const enqueue = (db: ReturnType<typeof createTestDriver>, id: number) => enqueueOp(db, {
  workspaceId: 1, table: "movements", kind: "insert", rowId: id, fields: { description: `local-${id}` }, now: new Date(NOW).toISOString(),
});
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt++) await new Promise((resolve) => setTimeout(resolve, 1));
  expect(predicate()).toBe(true);
}

it("delivers pending rows before a slow background ID reservation", async () => {
  const db = createTestDriver(); const rpc = transport();
  const engine = new SyncEngine({ db, transport: rpc, now: () => NOW });
  await engine.start(); await enqueue(db, 1); await enqueue(db, 2);
  let release!: (ids: number[]) => void;
  rpc.reserveIds.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const cycle = engine.syncNow(1);
  try {
    await until(() => rpc.reserveIds.mock.calls.length > 0);
    expect(rpc.pushBatch).toHaveBeenCalledTimes(1);
    expect(await countOutbox(db)).toBe(0);
  } finally { release([]); await cycle; await db.close(); }
});

it("does not multiply a transport failure across every ID pool", async () => {
  const db = createTestDriver(); const rpc = transport();
  rpc.reserveIds.mockRejectedValue(new Error("Network request failed"));
  const engine = new SyncEngine({ db, transport: rpc });
  await engine.syncNow(1);
  expect(rpc.reserveIds).toHaveBeenCalledTimes(1);
  await db.close();
});

it("yields ID replenishment when a new write arrives", async () => {
  const db = createTestDriver(); const rpc = transport();
  rpc.reserveIds.mockImplementationOnce(async () => { await enqueue(db, 1); return []; });
  const engine = new SyncEngine({ db, transport: rpc });
  await engine.syncNow(1);
  expect(rpc.reserveIds).toHaveBeenCalledTimes(1);
  expect(await countOutbox(db)).toBe(1);
  await db.close();
});

it("rejects incomplete, duplicate or unsafe blocks without partial writes or extra requests", async () => {
  const db = createTestDriver();
  const rpc = transport();
  let variant = 0;
  rpc.reserveIdBlocks = jest.fn(async (_ws: number, counts: Record<string, number>) => {
    const result = Object.fromEntries(Object.entries(counts).map(([k,n]) => [k,Array.from({ length:n },(_,i) => i+1)]));
    if (variant === 0) delete result.accounts;
    if (variant === 1) result.accounts[0] = 2;
    if (variant === 2) result.accounts[0] = Number.MAX_SAFE_INTEGER + 1;
    if (variant === 3) throw new Error("timeout");
    return result;
  });
  const engine = new SyncEngine({ db, transport:rpc });
  try {
    for (; variant < 4; variant++) {
      await engine.syncNow(1);
      expect(await db.all("select * from id_pool")).toHaveLength(0);
    }
    expect(rpc.reserveIds).not.toHaveBeenCalled();
    await engine.syncNow(1);
    expect(await db.get("select count(*) as n from id_pool")).toEqual({ n:2800 });
  } finally { await db.close(); }
});

it("falls back to the legacy RPC once per engine on an older server", async () => {
  const db = createTestDriver();
  const rpc = transport();
  rpc.reserveIdBlocks = jest.fn(async () => null);
  const engine = new SyncEngine({ db, transport:rpc });
  try {
    await engine.syncNow(1);
    await engine.syncNow(1);
    expect(rpc.reserveIdBlocks).toHaveBeenCalledTimes(1);
    expect(rpc.reserveIds).toHaveBeenCalledTimes(28);
  } finally { await db.close(); }
});

it("retains the original operation IDs when a timed-out batch is retried", async () => {
  const db = createTestDriver(); const rpc = transport(); let clock = NOW;
  const engine = new SyncEngine({ db, transport: rpc, now: () => clock });
  await engine.start(); await enqueue(db, 1); await enqueue(db, 2);
  rpc.pushBatch.mockRejectedValueOnce(new Error("timeout before response"));
  const first = await engine.syncNow(1);
  expect(first.retried).toBe(2);
  expect(await countOutbox(db)).toBe(2);
  expect(rpc.reserveIds).not.toHaveBeenCalled();
  clock += 5001;
  const pending = await listSendable(db, 1, 100, new Date(clock).toISOString());
  expect(pending.map((op) => op.status)).toEqual(["pending", "pending"]);
  const second = await engine.syncNow(1);
  expect(second.applied).toBe(2);
  expect(rpc.pushBatch.mock.calls[1][0].map((op) => op.op_id)).toEqual(rpc.pushBatch.mock.calls[0][0].map((op) => op.op_id));
  expect(await countOutbox(db)).toBe(0);
  await db.close();
});


it("continues past page 50 and only asks for unfinished tables", async () => {
  const db = createTestDriver();
  const rpc = transport();
  const engine = new SyncEngine({ db, transport: rpc });
  const since = "2026-12-01T00:00:00.123456Z";
  rpc.pullChanges.mockImplementation(async (ws, cursors, tables) => {
    const id = cursors.movements.after_id + 1;
    return { server_time: since, tables: Object.fromEntries(tables.map(table => [table,
      table === "movements" ? {
        rows: [{ id, workspace_id: ws, updated_at: since, occurred_at: since, movement_type: "expense", status: "posted" }],
        next: { since, after_id: id }, has_more: id < 101,
      } : { rows: [], next: cursors[table], has_more: false },
    ])) };
  });
  try {
    expect(await engine.syncNow(1)).toMatchObject({ error: null, hydrated: true, pulledRows: 101 });
    expect(rpc.pullChanges).toHaveBeenCalledTimes(101);
    expect(rpc.pullChanges.mock.calls[0][2]).toContain("accounts");
    for (const call of rpc.pullChanges.mock.calls.slice(1)) expect(call[2]).toEqual(["movements"]);
    expect(await db.get("select count(*) n from movements")).toMatchObject({ n: 101 });
  } finally { await db.close(); }
});

it.each(["cycle","missing","empty"])("rolls back a broken %s page and resumes from the committed cursor", async mode => {
  const db = createTestDriver();
  const rpc = transport();
  const engine = new SyncEngine({ db, transport: rpc });
  const since = "2026-12-01T00:00:00.123456Z";
  let broken = true;
  rpc.pullChanges.mockImplementation(async (ws, cursors): Promise<PullResponse> => {
    const id = cursors.movements.after_id + 1;
    if (id === 3 && broken && mode === "missing") return { server_time: since, tables: {} };
    return { server_time: since, tables: { movements: {
      rows: id === 3 && broken && mode === "empty" ? [] :
        [{ id, workspace_id: ws, updated_at: since, occurred_at: since, movement_type: "expense", status: "posted" }],
      next: { since, after_id: id === 3 && broken && mode === "cycle" ? 1 : id },
      has_more: broken,
    } } };
  });
  try {
    expect((await engine.syncNow(1)).error).toMatch(/descarga|página/);
    expect(rpc.pullChanges).toHaveBeenCalledTimes(3);
    expect(await engine.isTableHydrated(1,"movements")).toBe(false);
    expect(await db.get("select count(*) n from movements")).toMatchObject({ n: 2 });
    expect(rpc.liveIds).not.toHaveBeenCalled();
    broken = false;
    expect(await engine.syncNow(1)).toMatchObject({ error: null, hydrated: true, pulledRows: 1 });
    expect(await db.get("select count(*) n from movements")).toMatchObject({ n: 3 });
  } finally { await db.close(); }
});


it("reuses a verified movement list across restarts without extending its five-minute window", async () => {
  const db = createTestDriver();
  const rpc = transport();
  let clock = NOW;
  const marker = "a".repeat(64);
  const sync = (workspaceId=1) => new SyncEngine({db,transport:rpc,now:()=>clock})
    .syncNow(workspaceId,{forceReconcile:true});
  const read = jest.fn(async (_ws:number, _tables:readonly string[], token:string|null) => ({
    ids: (token ? { accounts:[] } : { accounts:[], movements:[] }) as Record<string,number[]>,
    movements_unchanged: !!token, movement_token: marker,
  }));
  rpc.liveIdsSince = read;
  try {
    for (const ws of [1,1,2,1]) {
      expect((await sync(ws)).error).toBeNull();
      clock += 60_000;
    }
    clock = NOW+300_000;
    expect((await sync()).error).toBeNull();
    clock = NOW-1;
    expect((await sync()).error).toBeNull();
    expect(read.mock.calls.map(c=>c[2])).toEqual([null,marker,null,marker,null,null]);
    expect(rpc.liveIds).not.toHaveBeenCalled();
    rpc.liveIdsSince = jest.fn(async()=>null);
    expect((await sync()).error).toBeNull();
    expect(rpc.liveIds).toHaveBeenCalledTimes(1);
    expect(await db.get("select value from meta where key='movement_live_token:1'")).toBeNull();
  } finally { await db.close(); }
});

it("does not delete the mirror on inconsistent, missing or invalid movement lists", async () => {
  const db = createTestDriver();
  const rpc = transport();
  const engine = new SyncEngine({db,transport:rpc});
  const marker = "a".repeat(64);
  const inspect = () => db.get("select id from movements where id=5");
  try {
    await engine.start();
    await db.run("insert into movements(id,workspace_id,movement_type,status,occurred_at,description,description_lc,updated_at,data) values(5,1,'income','posted','2026','','','2026','{}')");
    for (const answer of [
      { movements_unchanged:true, ids:{} },
      { movements_unchanged:false, ids:{} },
      { movements_unchanged:true, ids:{ movements:[] } },
      { movements_unchanged:false, ids:{ movements:[0] } },
    ]) {
      rpc.liveIdsSince = jest.fn(async()=>({ ...answer, ids:answer.ids as Record<string,number[]>, movement_token:marker }));
      expect((await engine.syncNow(1,{forceReconcile:true})).error).toBeTruthy();
      expect(await inspect()).toMatchObject({id:5});
      expect(await engine.isHydrated(1)).toBe(false);
    }
  } finally { await db.close(); }
});

it("clears the hint when a protected row survives a full reconciliation", async () => {
  const db = createTestDriver();
  const rpc = transport();
  const engine = new SyncEngine({db,transport:rpc});
  rpc.liveIdsSince = jest.fn(async()=>({ ids:{ movements:[] }, movements_unchanged:false, movement_token:"a".repeat(64) }));
  rpc.pushBatch.mockRejectedValue(new Error("Network request failed"));
  try {
    await engine.start();
    await enqueue(db,1);
    await engine.syncNow(1,{forceReconcile:true});
    expect(await countOutbox(db)).toBe(1);
    expect(await db.get("select value from meta where key='movement_live_token:1'")).toBeNull();
  } finally { await db.close(); }
});

it("commits the whole page and its cursors together, including a retry after a late SQL failure", async () => {
  const db = createTestDriver();
  const rpc = transport();
  const engine = new SyncEngine({ db, transport: rpc });
  const stamp = new Date(NOW).toISOString();
  rpc.pullChanges.mockImplementation(async (ws, _cursors, tables) => ({
    server_time: stamp,
    tables: Object.fromEntries(tables.map(table => [table, {
      rows: table === "accounts" ? [{ id:1, workspace_id:ws, updated_at:stamp, name:"fixture" }] : [],
      has_more:false, next:{ since:stamp, after_id:1 },
    }])),
  }));
  try {
    await engine.start();
    await db.exec("create trigger test_abort before insert on sync_cursors when new.table_name='categories' begin select raise(abort,'fixture'); end");
    expect((await engine.syncNow(1)).error).toContain("fixture");
    expect(await db.get("select count(*) n from accounts")).toMatchObject({n:0});
    expect(await db.get("select count(*) n from sync_cursors")).toMatchObject({n:0});
    expect(await engine.isTableHydrated(1,"accounts")).toBe(false);
    await db.exec("drop trigger test_abort");
    expect((await engine.syncNow(1)).error).toBeNull();
    const names = DIRECT_MIRRORED_TABLES;
    const cursors = await db.all<{table_name:string}>("select table_name from sync_cursors where workspace_id=1");
    expect(cursors.map(c=>c.table_name).sort()).toEqual([...names].sort());
    for (const name of names) expect(await engine.isTableHydrated(1,name)).toBe(true);
  } finally { await db.close(); }
});

it("consumes bundled history once, continues with the child cursor and rejects invalid snapshots", async () => {
  const db = createTestDriver();
  const rpc = transport();
  const engine = new SyncEngine({ db, transport:rpc });
  const table = "subscription_occurrences";
  const since = new Date(NOW).toISOString();
  const row = (id: number) => ({ id, workspace_id:1, updated_at:since, expected_amount:"10.25" });
  const first = { rows:[row(1)], has_more:true, next:{since,after_id:1}, live_ids:[1,2] };
  const last = { rows:[row(2)], has_more:false, next:{since,after_id:2}, live_ids:[1,2] };
  const bundle = (history: typeof last) => rpc.pullChanges.mockResolvedValueOnce({
    server_time:since,tables:{},subscription_history:history,
  });
  const child = jest.fn(async () => last);
  rpc.pullSubscriptionOccurrences = child;
  const ids = () => db.all("select id from subscription_occurrences order by id");
  try {
    bundle(first);
    expect(await engine.syncNow(1)).toMatchObject({error:null,pulledRows:2});
    expect(rpc.pullSubscriptionOccurrences).toHaveBeenCalledTimes(1);
    expect(rpc.pullSubscriptionOccurrences).toHaveBeenCalledWith(1,first.next,1000);
    expect(await ids()).toEqual([{id:1},{id:2}]);
    for (const bad of [
      { ...last, live_ids:[0] },
      { ...last, live_ids:[] },
      { ...last, rows:[{ ...row(1), workspace_id:2 }],live_ids:[] },
      { ...last, live_ids:[Number.MAX_SAFE_INTEGER + 1] },
    ]) {
      bundle({ ...bad, next:{since,after_id:3} });
      expect((await engine.syncNow(1)).error).toMatch(/inválido/);
      expect(await ids()).toEqual([{id:1},{id:2}]);
      expect(await db.get("select after_id from sync_cursors where table_name=?",[table])).toEqual({after_id:2});
    }
    bundle({ ...last,rows:[],live_ids:[2] });
    expect((await engine.syncNow(1)).error).toBeNull();
    expect(await ids()).toEqual([{id:2}]);
    expect(rpc.pullSubscriptionOccurrences).toHaveBeenCalledTimes(1);
    child.mockResolvedValueOnce({ ...last, rows:[], live_ids:[2] });
    expect((await engine.syncNow(1)).error).toBeNull();
    expect(rpc.pullSubscriptionOccurrences).toHaveBeenCalledTimes(2);
    bundle({ ...last,rows:[],live_ids:[1,2] });
    child.mockResolvedValueOnce({ ...last, rows:[row(1),row(2)] });
    expect((await engine.syncNow(1)).error).toBeNull();
    expect(rpc.pullSubscriptionOccurrences).toHaveBeenLastCalledWith(1,{since:null,after_id:0},1000);
    expect(await ids()).toEqual([{id:1},{id:2}]);
    bundle({ ...last,rows:[],live_ids:[3] });
    child.mockResolvedValueOnce({ ...last, rows:[],live_ids:[3] });
    expect((await engine.syncNow(1)).error).toMatch(/Faltan pagos/);
    expect(await ids()).toEqual([{id:1},{id:2}]);
    expect(rpc.pullSubscriptionOccurrences).toHaveBeenCalledTimes(4);
  } finally { await db.close(); }
});
