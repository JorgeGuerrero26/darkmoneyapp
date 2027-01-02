import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import "tsx/cjs";
import { createTestServer } from "../../../lib/offline/__tests__/helpers/pglite-server.ts";
import { configureHistory, httpTransport, pgListener } from "./http-control.mjs";
import { server } from "../server.mjs";

for (const profile of [false,true]) {
  test("local confirmation metrics are numeric and only present when opted in: "+profile,async t=>{
    const uid=randomUUID(),auth="Bearer "+randomUUID();
    const pg=await createTestServer();
    t.after(pg.close);
    const tx=pg.transportFor(uid);
    const d=await server({profile,historyDeltas:true,combinedPages:true,verify:h=>h===auth?uid:null});
    t.after(d.close);
    for(const lab of [pg,d]) await lab.addMember(1,uid);
    await configureHistory(pg,uid,tx,true,true);
    const pgOrigin=await pgListener(t,tx,auth,{profile});
    const insert="insert into accounts(workspace_id,name) values(1,'synthetic')";
    await pg.admin.exec(insert);
    await d.db.prepare(insert).run();
    for(const origin of [pgOrigin,d.origin]) {
      const metrics=[];
      const tr=httpTransport(origin,auth,metrics,{historyDeltas:true,compactConfirm:true,attached:true});
      const [row_id]=await tr.reserveIds(1,"movements",1);
      assert.equal(metrics[0].timing,undefined);
      const op={op_id:randomUUID(),workspace_id:1,row_id,kind:"insert",table:"movements",
        fields:{movement_type:"expense",status:"posted",source_account_id:1,source_amount:1.23,
          occurred_at:"2025-02-01T00:00:00Z",client_dedupe_key:randomUUID()}};
      for(const retry of [false,true]) {
        const reply=await tr.pushMovementAndPull(op,{},["movements"],100,null);
        assert.equal(reply.results[0].status,"applied");
        assert.equal(!!reply.results[0].replayed,retry);
        const sample=metrics.at(-1);
        assert.equal(!!sample.timing,profile);
        if(profile) {
          const names=origin===pgOrigin?["dbMs","serviceMs"]:["dbMs","identityMs","serviceMs","sqlMs"];
          assert.deepEqual(Object.keys(sample.timing).sort(),names);
          for(const value of Object.values(sample.timing)) assert.ok(Number.isFinite(value)&&value>=0);
          assert.ok(sample.timing.dbMs+(sample.timing.identityMs??0)<=sample.timing.serviceMs+0.01);
          assert.ok(Math.abs(sample.decodeMs+sample.arrivalMs-sample.elapsedMs)<0.001);
          t.diagnostic(JSON.stringify(sample.timing));
        }
      }
      for(const [authorization,ws] of [["Bearer "+randomUUID(),1],[auth,2]]) {
        const res=await fetch(origin+"/push_and_pull",{method:"POST",redirect:"error",
          headers:{"content-type":"application/json",authorization},
          body:JSON.stringify({ws,ops:[{...op,workspace_id:ws}],cursors:{},tables:["movements"],limit:100,include_history:true})});
        assert.equal(res.status,ws===1?401:403);
        assert.equal(res.headers.get("x-local-counts"),null);
        await res.text();
      }
    }
  });
}
