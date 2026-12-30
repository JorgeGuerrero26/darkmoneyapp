import { isDeepStrictEqual as same } from "node:util";
import { signature } from "../write.mjs";
import { balances, extract, snapshot, loadReplica } from "./transfer.mjs";

// A single lab coordinator, two transports. Never used as a distributed lock.
export function rehearsal(pg,d,owner,journal) {
  const history = journal.read();
  // A restarted coordinator cannot resume writes automatically.
  let destination = history.length ? "closed" : "postgres";
  const inFlight = new Set();
  const known = new Map();
  for (const { kind,data } of history) {
    if (kind === "cut") continue;
    for (const [id,digest] of data.signatures) known.set(id,digest);
  }
  const first = pg.transportFor(owner), second = d.transportFor(owner);
  let point = history.find(entry => entry.kind === "cut")?.data;
  async function freeze() {
    destination = "closed";
    await Promise.all([...inFlight]);
  }
  function send(job) {
    if (destination === "closed") throw Error("frozen");
    const task = job(destination);
    inFlight.add(task);
    return task.finally(() => inFlight.delete(task));
  }
  const transport = {
    ...Object.fromEntries(["pullChanges","pullSubscriptionOccurrences","liveIds","reserveIds"].map(method =>
      [method,(...args) => send(target => (target === "postgres" ? first : second)[method](...args))])),
    async pushBatch(batch) {
      if (!batch.length || batch.some(op => op.workspace_id !== 1)) throw Error("outside pilot");
      return send(async target => {
        const ids = batch.map(op => op.op_id);
        if (new Set(ids).size !== ids.length) throw Error("duplicate op_id");
        const signatures = await Promise.all(batch.map(async op => [op.op_id,await signature(op)]));
        const old = (await pg.admin.query("SELECT op_id,result FROM sync_applied_ops WHERE user_id=$1 AND workspace_id=1 AND op_id=ANY($2::uuid[])",
          [owner,ids])).rows;
        for (const [id,digest] of signatures) {
          if (known.has(id) && known.get(id) !== digest) throw Error("receipt mismatch");
        }
        if (old.length) {
          if (old.length !== ids.length) throw Error("mixed receipt epochs");
          if (ids.some(id => !known.has(id))) throw Error("unverified receipt");
          return ids.map(id => ({ ...old.find(row => row.op_id === id).result, replayed:true }));
        }
        journal.append(target,{ signatures,batch });
        for (const [id,digest] of signatures) known.set(id,digest);
        return target === "postgres" ? first.pushBatch(batch) : second.pushBatch(batch);
      });
    },
  };
  async function switchToD1() {
    if (destination !== "postgres" || point) throw Error("cut not available");
    await freeze();
    point = await extract(pg);
    await loadReplica(d,point);
    if (!same(await extract(pg),point)) throw Error("source changed during copy");
    journal.append("cut",point);
    destination = "d1";
  }
  async function rollback() {
    await freeze();
    if (!point) throw Error("missing cut");
    const state = await snapshot(d);
    const receipts = (await d.db.prepare("SELECT op_id,user_id,workspace_id,signature FROM sync_applied_ops").all()).results;
    if (receipts.some(r => r.user_id !== owner || r.workspace_id !== 1)) throw Error("untracked writer");
    const remaining = new Map(receipts.map(r => [r.op_id,r.signature]));
    const pending = [];
    for (const entry of journal.read()) {
      if (entry.kind !== "d1") continue;
      const ops = entry.data.batch;
      const confirmed = [];
      for (const op of ops) if (remaining.get(op.op_id) === await signature(op)) confirmed.push(op);
      if (!confirmed.length) continue;
      if (confirmed.length !== ops.length) throw Error("partial journal");
      pending.push(ops);
      for (const op of ops) remaining.delete(op.op_id);
    }
    if (remaining.size) throw Error("untracked receipt");
    for (const ops of pending) {
      const outcomes = await first.pushBatch(ops);
      if (outcomes.some(r => r.status !== "applied")) throw Error("replay conflict");
    }
    await pg.db.transaction(async tx => {
      for (const [name,last] of Object.entries(state.reservations)) {
        if (!Number.isSafeInteger(last)) throw Error("invalid sequence");
        await tx.query(`SELECT setval(pg_get_serial_sequence($1,'id'),greatest($2::bigint,(SELECT last_value FROM ${name}_id_seq)))`,[name,last]);
      }
      for (const file of state.files) {
        await tx.query(`INSERT INTO lab_objects VALUES($1,$2,$3,$4)
          ON CONFLICT(bucket,key) DO UPDATE SET mime=excluded.mime,data=excluded.data`,
          [file.bucket,file.key,file.mime,file.data]);
      }
      for (const file of point.files) {
        if (!state.files.some(f => f.bucket===file.bucket && f.key===file.key)) {
          await tx.query("DELETE FROM lab_objects WHERE bucket=$1 AND key=$2",[file.bucket,file.key]);
        }
      }
    });
    const restored = await extract(pg);
    if (!same(balances(state),balances(restored))) throw Error("balance mismatch");
    // Replay assigns new server clocks. Compare all business fields including occurred_at at full precision.
    for (const { table,row_id } of pending.flat()) for (const copy of [state,restored]) {
      const row = copy.rows[table].find(r => r.id === row_id);
      if (row) { delete row.updated_at; delete row.created_at; }
    }
    if (!same(state,restored)) throw Error("reconciliation failed");
    destination = "postgres";
    return { confirmed:receipts.length, groups:pending.length };
  }
  return { transport,switchToD1,rollback,writer:() => destination };
}
