import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { migration, seed, stamp, verify } from "./movement-fixtures.mjs";

const require = createRequire(import.meta.url);
const { createTestDriver } = require("../../../lib/offline/__tests__/helpers/node-sqlite-driver.ts");
const { createMovementLocal } = require("../../../lib/offline/movement-writes.ts");
const { SyncEngine } = require("../../../lib/offline/sync-engine.ts");
const { countOutbox } = require("../../../lib/offline/outbox.ts");
const { addPoolIds } = require("../../../lib/offline/id-pool.ts");
// Without this option keep the original comparison of separate vs bundled reads.
const historyMode = process.env.DM_SCALE_HISTORY_VERSIONS ?? "off";
assert.ok(["off","bundled","separate"].includes(historyMode));
const versioned = historyMode !== "off";
const bundledControl = historyMode === "bundled";

function summarize(rows) {
  assert.equal(rows.length,100);
  return Object.fromEntries(Object.keys(rows[0]).map(key => {
    const values = rows.map(row=>row[key]).sort((a,b)=>a-b);
    assert.ok(values.every(Number.isFinite));
    return [key, [0.5*(values[49]+values[50]),values[94]].map(n=>+n.toFixed(3))];
  }));
}

for (const [size,history] of [[10000,0],[50000,100],[100000,100],[100000,10000]]) {
  test(`paired confirmations with ${size} movements and ${history} payments`, async t => {
    const pg = await createTestServer();
    t.after(pg.close);
    const db = createTestDriver();
    t.after(()=>db.close());
    const uid = randomUUID();
    await pg.addMember(1,uid);
    await seed(pg,size);
    await pg.admin.exec(await migration("20261231160000_pull_changes_delta.sql"));
    if (versioned) {
      await pg.admin.exec(await migration("20261231164600_subscription_history_versions.sql"));
      await pg.admin.exec(await migration("20261231165400_subscription_history_cursor.sql"));
    }
    await pg.admin.exec(`
      INSERT INTO subscriptions(workspace_id) VALUES(1),(2);
      INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount)
        SELECT 1,'2024-01-01'::date+i,19.29 FROM generate_series(1,${history}) i;
      INSERT INTO subscription_occurrences(subscription_id,due_date,expected_amount) VALUES(2,'2025-01-01',999.99);
      ANALYZE subscription_occurrences;
    `);
    const remote = pg.transportFor(uid);
    const logs = { control:[],delta:[] };
    const historyBytes = { control:0,delta:0 };
    let historyReply;
    let active;
    let delta = false;
    async function measure(key,fn) {
      if (!active) return fn();
      const start = performance.now();
      const value = await fn();
      active[key] += performance.now()-start;
      active.calls++;
      return value;
    }
    const transport = {
      ...remote,
      historyVersions:versioned,
      pushBatch:ops=>measure("push",()=>remote.pushBatch(ops)),
      pullChanges(ws,cursors,tables,limit,token) {
        if (!delta && !bundledControl) return measure("read",()=>remote.pullChanges(ws,cursors,tables,limit));
        return measure("read",()=>pg.asUser(uid,async () => {
          const args = [ws,JSON.stringify(cursors),tables,limit];
          const {rows} = versioned && delta
            ? await pg.db.query("SELECT public.pull_changes_with_history($1,$2::jsonb,$3::text[],$4,$5) r",[...args,token ?? null])
            : await pg.db.query("SELECT public.pull_changes_delta($1,$2::jsonb,$3::text[],$4,true) r",args);
          const {subscription_history,history_token,history_unchanged} = rows[0].r;
          historyReply = {subscription_history,history_token,history_unchanged};
          return rows[0].r;
        }));
      },
      pullSubscriptionOccurrences:(...args)=>measure("read",async ()=>{
        const page = await remote.pullSubscriptionOccurrences(...args);
        historyReply = {subscription_history:page};
        return page;
      }),
      reserveIds:(...args)=>measure("extra",()=>remote.reserveIds(...args)),
      liveIds:(...args)=>measure("extra",()=>remote.liveIds(...args)),
    };
    const engine = new SyncEngine({db,transport});
    assert.equal((await engine.syncNow(1)).error,null);
    const opening = await verify(pg,db,size);
    // Keep pool refill and reconciliation outside the confirmation samples in both paths.
    await addPoolIds(db,1,"movements",await remote.reserveIds(1,"movements",100));
    const checkHistory = async () => {
      const actual = await db.all("select id,money_cents from subscription_occurrences order by id");
      assert.equal(actual.length,history);
      assert.ok(actual.every((row,i)=>row.id===i+1 && row.money_cents===1929));
    };
    await checkHistory();
    if (versioned) {
      delta = true;
      assert.equal((await engine.syncNow(1)).error,null);
      assert.equal(historyReply.subscription_history.live_ids.length,history);
    }

    // ABBA alternation on one server, user, workspace and mirror. Both paths run 100 times.
    for (let i=0;i<200;i++) {
      delta = i%4===1 || i%4===2;
      const input = { workspaceId:1, userId:uid, fields:{
        movement_type:"expense",status:"posted",source_account_id:1,source_amount:1.23,
        occurred_at:stamp,description:"synthetic expense",client_dedupe_key:"paired-"+i,
      }};
      const start = performance.now();
      const saved = await createMovementLocal(db,input);
      const save = performance.now()-start;
      assert.ok(saved);
      assert.equal((await createMovementLocal(db,input)).id,saved.id);
      assert.equal(await countOutbox(db),1);
      historyReply = null;
      active = {save,push:0,read:0,extra:0,calls:0};
      const before = performance.now();
      const result = await engine.syncNow(1);
      const total = performance.now()-before;
      assert.equal(result.error,null);
      assert.equal(result.applied,1);
      assert.equal(result.retried+result.rejected+result.review,0);
      assert.equal(await countOutbox(db),0);
      assert.equal(active.extra,0);
      assert.equal(active.calls,delta || bundledControl ? 2 : 3);
      if (versioned && delta) {
        assert.equal(historyReply.history_unchanged,true);
        assert.equal(historyReply.subscription_history,undefined);
      } else {
        assert.equal(historyReply.subscription_history.live_ids.length,history);
      }
      historyBytes[delta ? "delta" : "control"] += Buffer.byteLength(JSON.stringify(historyReply));
      const {push,read} = active;
      logs[delta ? "delta" : "control"].push({save,push,read,local:total-push-read,total});
      active = null;
    }
    await checkHistory();
    assert.equal(await verify(pg,db,size+200),opening-200*123);
    if (versioned && history) {
      delta = true;
      await pg.admin.exec("UPDATE subscription_occurrences SET expected_amount=19.36 WHERE id=1");
      const edit = await engine.syncNow(1);
      assert.equal(edit.error,null);
      assert.equal(edit.pulledRows,1);
      assert.equal((await db.get("select money_cents from subscription_occurrences where id=1")).money_cents,1936);
      assert.equal(historyReply.history_unchanged,false);
      await pg.admin.exec("DELETE FROM subscription_occurrences WHERE id=1");
      assert.equal((await engine.syncNow(1)).error,null);
      assert.equal(historyReply.history_unchanged,false);
      assert.equal(historyReply.subscription_history.live_ids.length,history-1);
      assert.equal(await db.get("select id from subscription_occurrences where id=1"),null);
      assert.equal((await engine.syncNow(1)).error,null);
      assert.equal(historyReply.history_unchanged,true);
    }
    t.diagnostic(JSON.stringify({size,history,historyMode,historyBytes,control:summarize(logs.control),delta:summarize(logs.delta)}));
  });
}
