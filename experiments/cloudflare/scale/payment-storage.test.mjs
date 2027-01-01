import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { server } from "../server.mjs";

test("D1 retains only 16 IDs and tokens per member without extra write operations per payment", async t=>{
  const samples=[];
  for(const historyDeltas of [false,true]) {
    const d=await server({historyVersions:true,historyDeltas});
    t.after(d.close);
    await d.db.prepare(`INSERT INTO subscriptions(workspace_id,name,amount,frequency,next_due_date)
      VALUES(1,'fixture','1.98','monthly','2026-01-01')`).run();
    await d.db.prepare(`INSERT INTO subscription_occurrences(id,subscription_id,due_date,expected_amount,notes)
      VALUES(10000,1,'2026-01-01','1.98','synthetic-note')`).run();
    const writes=[];
    for(let members=1;members<=7;members++) {
      await d.addMember(1,randomUUID());
      for(let i=0;i<20;i++) {
        const result=await d.db.prepare("UPDATE subscription_occurrences SET expected_amount=? WHERE id=10000")
          .bind("2."+String(i+10)).run();
        if(i===19) writes.push(result.meta.rows_written);
      }
      const rows=await d.db.prepare("SELECT recent FROM subscription_history_versions WHERE workspace_id=1").all();
      assert.equal(rows.results.length,members);
      for(const {recent} of rows.results) {
        const entries=JSON.parse(recent);
        assert.equal(entries.length,historyDeltas ? 16 : 0);
        for(const entry of entries) {
          assert.deepEqual(Object.keys(entry).sort(),["base","id"]);
          assert.equal(entry.id,10000);
          assert.match(entry.base,/^[0-9a-f]{64}$/);
        }
      }
    }
    const {bytes}=await d.db.prepare("SELECT sum(length(cast(recent as blob))) bytes FROM subscription_history_versions").first();
    t.diagnostic(JSON.stringify({historyDeltas,writes,sevenMembersBytes:bytes}));
    samples.push(writes);
    await d.db.prepare("DELETE FROM workspace_members WHERE workspace_id=1").run();
    assert.equal((await d.db.prepare("SELECT count(*) n FROM subscription_history_versions").first()).n,0);
  }
  assert.deepEqual(samples[1],samples[0]);
});
