import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { server } from "../server.mjs";
import { selectLabAccounts as mobile } from "../../../services/queries/lab-accounts.ts";
import { selectLabAccounts as web } from "../../../../DarkMoney-cloudflare-b/src/services/queries/lab-accounts.ts";

const config = { development:true, url:"http://127.0.0.1:54321", spaces:"1, 9" };

test("mobile and web selectors use a read-only Worker with the Supabase client in local development", async t => {
  const user = randomUUID(), session = randomUUID();
  const d = await server({ accountsOnly:true, verify: h => h === "Bearer " + session ? user : null });
  t.after(d.close);
  await d.addMember(1,user);
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<501)
    INSERT INTO accounts(workspace_id,name,opening_balance) SELECT 1,'fixture','2.30' FROM seq`).run();
  const reference = Array.from({length:501},(_,i) => ({id:501-i,workspace_id:1,name:"fixture",opening_balance:2.30}));
  let calls = 0;
  const client = createClient(config.url,"fixture",{ accessToken: async () => session,
    global:{ fetch:async (url, init) => {
      calls++;
      const request = new Request(url,init);
      assert.equal(request.url,config.url + "/functions/v1/pull_changes");
      const token = request.headers.get("authorization").slice(7);
      const r = await d.login(token).send("pull_changes",await request.json());
      return new Response(await r.text(),{ status:r.status,headers:{"content-type":"application/json"} });
    } } });
  async function read(body) {
    const { data,error } = await client.functions.invoke("pull_changes",{ body });
    assert.equal(error,null);
    return data;
  }
  for (const select of [mobile,web]) {
    const from = calls;
    for (const options of [{ ...config,development:false }, { ...config,url:"https://fixture.invalid" },
      { ...config, spaces:"10,11" }, { ...config,url:"http://localhost:54321.invalid" }]) {
      assert.equal(await select(options,1,reference,read),reference);
    }
    assert.equal(calls,from);
    const rows = await select(config,1,reference,read);
    assert.equal(calls,from+2);
    assert.deepEqual(rows,reference.map(row => ({...row,opening_balance:"2.30"})));
    await assert.rejects(select(config,1,reference.slice(1),read));
    await assert.rejects(select(config,1,reference,async body => {
      if (body.cursors.accounts) throw Error("offline");
      return read(body);
    }), /offline/);
    for (const changed of [{ opening_balance:"3.30" },{workspace_id:2},{id:2}]) {
      await assert.rejects(select(config,1,reference,async body => {
        const response = await read(body);
        Object.assign(response.tables.accounts.rows[0],changed);
        return response;
      }));
    }
  }
  for (const path of ["reserve_ids","reserve_id_blocks","push_batch","put_file","summary","pull_subscription_occurrences"]) {
    const r = await d.login(session).send(path,{ws:1});
    assert.equal(r.status,403);
    await r.text();
  }
  const denied = await d.login(session).send("pull_changes", {ws:1, tables:["accounts"], limit:1, include_history:true,
    cursors:{subscription_occurrences:{since:"2025-01-01T00:00:00Z"}}});
  assert.equal(denied.status,403);
  await denied.text();
  await d.db.prepare("DELETE FROM workspace_members").run();
  await assert.rejects(mobile(config,1,reference,read));
});
