import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { server } from "../server.mjs";
import { authLab } from "./auth-lab.mjs";
import { quota } from "./limits.mjs";
import { createClient } from "@supabase/supabase-js";
import { selectLabAccounts as mobile } from "../../../services/queries/lab-accounts.ts";
import { selectLabAccounts as web } from "../../../../DarkMoney-cloudflare-b/src/services/queries/lab-accounts.ts";

test("GoTrue, local mailbox, token refresh, session revocation and account removal", async t => {
  const { api, admin, verify, link, fetch, accounts } = await authLab(t);
  const budget = quota(verify);
  const d = await server({ verify: budget.authorize, accountsOnly:true });
  t.after(d.close);
  assert.equal(new URL(d.origin).hostname,"127.0.0.1");
  await d.db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<501)
    INSERT INTO accounts(workspace_id,name,opening_balance) SELECT 1,'fixture','2.30' FROM seq`).run();
  const read = async token => {
    const response = await d.login(token).send("pull_changes",{ ws:1, tables:["accounts"],limit:1,role:"owner",uid:randomUUID() });
    await response.text();
    return response.status;
  };
  async function call(path, data, token, method = "POST", expected = 200) {
    const response = await fetch(api + path,{ method, redirect: "error",
      headers: { "content-type":"application/json", ...token && { authorization:"Bearer " + token } },
      body: data && JSON.stringify(data) });
    const body = await response.text();
    assert.equal(response.status, expected, method + " " + path.split("?")[0]);
    return body ? JSON.parse(body) : {};
  }
  const email = randomUUID() + "@example.invalid";
  const creds = { email, password: randomUUID() };
  const signup = await call("/signup",creds);
  const confirmed = await link("signup");
  assert.equal(await read(confirmed.access_token),403);
  await d.addMember(1,signup.id);
  assert.equal(await read(confirmed.access_token),200);
  assert.equal(await read(admin),401);
  const login = data => call("/token?grant_type=password", data);
  const refresh = value => call("/token?grant_type=refresh_token",{ refresh_token:value });
  const session = await login(creds);
  assert.equal(session.user.id,signup.id);
  const next = await refresh(session.refresh_token);
  assert.equal(next.user.id, signup.id);
  assert.equal(await read(next.access_token),200);
  // The HTTP client targets the ephemeral listener, never the developer's local Supabase instance.
  const client = createClient(d.origin,"local",{ accessToken:async () => next.access_token });
  const readPage = async body => {
    const { data,error } = await client.functions.invoke("pull_changes",{ body });
    if (error) throw Error("local HTTP " + error.context?.status);
    return data;
  };
  const config = { development:true,url:"http://127.0.0.1:54321",spaces:"1" };
  for (const select of [mobile,web]) {
    const result = await select(config,1,accounts,readPage);
    assert.deepEqual(result,accounts.map(row => ({ ...row,opening_balance:"2.30" })));
  }
  await assert.rejects(readPage({ws:2,tables:["accounts"],limit:1}),/403/);
  await call("/logout?scope=local",undefined,next.access_token,"POST",204);
  await assert.rejects(mobile(config,1,accounts,readPage),/401/);
  await assert.rejects(web(config,1,accounts,readPage),/401/);
  assert.equal(await read(next.access_token),401);
  await assert.rejects(refresh(next.refresh_token), e => e.actual === 400);
  await sleep(1100);
  await call("/recover",{ email });
  const recovered = await link("recovery");
  const reset = { email, password: randomUUID() };
  const profile = await call("/user",{ password: reset.password },recovered.access_token,"PUT");
  assert.equal(profile.id,signup.id);
  await assert.rejects(login(creds), e => e.actual === 400);
  const final = await login(reset);
  assert.ok(final.expires_in <= 10);
  await sleep((final.expires_in + 1)*1000);
  assert.equal(await read(final.access_token),401);
  const restored = await refresh(final.refresh_token);
  assert.equal(await read(restored.access_token),200);
  await call("/admin/users/" + signup.id,undefined,admin,"DELETE");
  assert.equal(await read(restored.access_token),401);
  await assert.rejects(login(reset), e => e.actual === 400);
  assert.equal(budget.stats().alarm,false);
});

test("local quota alerts at 80% and stops admitting requests at 100%",async () => {
  const gate = quota(() => true,5);
  for (let i=0; i<4; i++) await gate.authorize();
  assert.equal(gate.stats().alarm,true);
  assert.equal(await gate.authorize(),true);
  assert.equal(await gate.authorize(),null);
  assert.deepEqual(gate.stats(),{ accepted:5, denied:1, alarm:true });
});
