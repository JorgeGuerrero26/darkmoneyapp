import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { utc } from "../values.mjs";

// Load the existing web signature and plan rules with only a generated secret.
// No Deno credentials, client, network or provider checkout are installed.
function paddleFixture(key) {
  const path = "../DarkMoney-cloudflare-b/supabase/functions/_shared/paddle.ts";
  const source = ts.transpileModule(readFileSync(path,"utf8"),{ compilerOptions:{
    module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,
  } }).outputText;
  const api = {};
  new Function("exports","require","fetch",source)(api,specifier => {
    assert.equal(specifier,"./billing.ts");
    return { getRequiredEnv(name) { assert.equal(name,"PADDLE_WEBHOOK_SECRET"); return key; } };
  },() => { throw Error("network disabled"); });
  return api;
}

function ledger(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE receipts(provider TEXT,id TEXT,user TEXT,stamp TEXT,pro INTEGER,PRIMARY KEY(provider,id));
    CREATE TABLE plans(user TEXT PRIMARY KEY,source TEXT,stamp TEXT,pro INTEGER);
    CREATE TABLE tasks(kind TEXT,scope TEXT,slot TEXT,PRIMARY KEY(kind,scope,slot));`);
  const enqueue = (kind,scope,slot) => db.prepare("INSERT OR IGNORE INTO tasks VALUES(?,?,?)").run(kind,scope,slot).changes;
  function accept({ provider,id,user,at,pro }) {
    db.exec("BEGIN");
    try {
      const stamp = utc(at);
      let status = "replay";
      const receipt = db.prepare("SELECT * FROM receipts WHERE provider=? AND id=?").get(provider,id);
      if (receipt) {
        if (receipt.user !== user || receipt.stamp !== stamp || receipt.pro !== Number(pro)) throw Error("manual review");
      } else {
        db.prepare("INSERT INTO receipts VALUES(?,?,?,?,?)").run(provider,id,user,stamp,Number(pro));
        const active = db.prepare("SELECT * FROM plans WHERE user=?").get(user);
        if (active && active.source !== provider) throw Error("manual review");
        if (active && active.stamp === stamp && active.pro !== Number(pro)) throw Error("manual review");
        if (active && active.stamp >= stamp) status = "old";
        else {
          db.prepare("INSERT OR REPLACE INTO plans VALUES(?,?,?,?)").run(user,provider,stamp,Number(pro));
          if (active?.pro !== Number(pro)) enqueue("plan",user,stamp);
          status = "applied";
        }
      }
      db.exec("COMMIT");
      return status;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return { db,accept,enqueue };
}

const mac = (key,body) => createHmac("sha256",key).update(body).digest("hex");
test("Paddle local signature and entitlement code with atomic delivery ledger", async t => {
  const key = randomBytes(32).toString("hex"), user = randomUUID();
  const { accept,db } = ledger(t);
  const api = paddleFixture(key);
  const ts = Math.floor(Date.now()/1000);
  const body = (event_id,status,occurred_at) => JSON.stringify({event_id,occurred_at,event_type:"subscription.updated",
    data:{ id:"fixture",status,custom_data:{user_id:user} }});
  const signed = (raw,time=ts) => "ts=" + time + ";h1=" + mac(key,time+":"+raw);
  async function receive(raw,header) {
    if (!(await api.validatePaddleWebhookSignature(raw,header)).valid) throw Error("signature");
    const event = JSON.parse(raw);
    const plan = api.resolveEntitlementFromPaddleSubscription(event.data);
    return accept({provider:"paddle",id:event.event_id,user:api.extractUserIdFromPaddleCustomData(event.data.custom_data),
      pro:plan.proAccessEnabled,at:event.occurred_at});
  }
  const start = body("start","active","2026-01-01T00:00:00.000001Z");
  const old = body("old","active","2026-01-01T00:00:00.000002Z");
  const end = body("end","canceled","2026-01-01T00:00:00.000003Z");
  await assert.rejects(receive(start,signed(start,ts-600)),/signature/);
  await assert.rejects(receive(start,signed(end)),/signature/);
  assert.equal(db.prepare("SELECT count(*) n FROM receipts").get().n,0);
  assert.equal(await receive(start,signed(start)),"applied");
  assert.equal(db.prepare("SELECT pro FROM plans").get().pro,1);
  assert.deepEqual((await Promise.all([receive(end,signed(end)),receive(end,signed(end))])).sort(),["applied","replay"]);
  assert.equal(await receive(old,signed(old)),"old");
  const clash = body("end","active","2026-01-01T00:00:00.000004Z");
  await assert.rejects(receive(clash,signed(clash)),/manual review/);
  const tied = body("new","active","2026-01-01T00:00:00.000003Z");
  await assert.rejects(receive(tied,signed(tied)),/manual review/);
  assert.equal(db.prepare("SELECT count(*) n FROM receipts").get().n,3);
  assert.equal(db.prepare("SELECT pro FROM plans").get().pro,0);
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get().n,2);
});

test("Mercado Pago local manifest with provider state lookup, no client-supplied plan", t => {
  const { accept,db } = ledger(t);
  const key = randomBytes(32), user = randomUUID(), requestId = randomUUID();
  const seconds = Math.floor(Date.now()/1000);
  const manifest = (id,time) => "id:" + id + ";request-id:" + requestId + ";ts:" + time + ";";
  const provider = new Map([
    ["100",{user,at:"2026-02-28T14:00:00Z",status:"approved"}],
    ["101",{user,at:"2026-03-01T14:00:00Z",status:"refunded"}],
    ["102",{user,at:"2026-02-28T15:00:00Z",status:"approved"}],
  ]);
  function receive(id,time=seconds,signature=mac(key,manifest(id,time))) {
    const expected = mac(key,manifest(id,time));
    if (!/^\d+$/.test(id) || !/^[a-f0-9]{64}$/.test(signature) || !Number.isSafeInteger(time) || Math.abs(time-seconds)>300 ||
        !timingSafeEqual(Buffer.from(signature,"hex"),Buffer.from(expected,"hex"))) throw Error("signature");
    const current = provider.get(id);
    if (!current) throw Error("unverified");
    return accept({provider:"mercado_pago",id:id+"/"+current.at,user:current.user,
      at:current.at,pro:current.status==="approved"});
  }
  assert.throws(() => receive("101",seconds,mac(key,manifest("100",seconds))),/signature/);
  assert.throws(() => receive("100",seconds-600),/signature/);
  assert.throws(() => receive("100",NaN),/signature/);
  assert.throws(() => receive("999"),/unverified/);
  assert.deepEqual(["100","100","101","102"].map(id => receive(id)),["applied","replay","applied","old"]);
  assert.equal(db.prepare("SELECT pro FROM plans").get().pro,0);
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get().n,2);
  assert.throws(() => accept({provider:"paddle",id:"conflict",user,at:"2026-03-02T14:00:00Z",pro:true}),/manual review/);
  assert.equal(db.prepare("SELECT count(*) n FROM receipts").get().n,3);
});

test("single scheduler and notification sink across a simulated cut", t => {
  const { enqueue,db } = ledger(t);
  const jobs = ["daily-notification-digest-lima-9pm","proactive-insights-weekly","proactive-insights-anomaly",
    "app-error-logs-retention","sync-exchange-rates","push","email-confirmed","ai-summary"];
  const scope = randomUUID();
  const run = (worker,active,slot) => jobs.map(name => worker === active ? enqueue(name,scope,slot) : 0);
  for (const slot of ["2026-02-28","2026-03-01"]) {
    for (const owner of ["pg","closed","d1","pg"]) {
      for (const candidate of ["pg","d1"]) run(candidate,owner,slot);
    }
  }
  assert.equal(db.prepare("SELECT count(*) n FROM tasks").get().n,jobs.length*2);
});
